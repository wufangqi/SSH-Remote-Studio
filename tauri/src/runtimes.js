'use strict';
// Runtimes page (was the Agents page): the agent CLIs available on one host.
//
// P0 replaced the task monitor with a runtime view:
//   * built-in adapters (codex, pi) are always listed; dispatchable.
//   * runtimes detected by probing a host are listed for that host. A
//     structured adapter (claude, cursor-agent, qoderclicn) is dispatchable;
//     a detect-only CLI (gemini) stays read-only because the bridge has no
//     adapter for it.
//   * custom runtimes (`<data>/agent-runtimes.json` via `agent_runtimes_*`) are
//     dispatchable and editable per host.
//
// The inventory itself is backend-owned: `agent_runtimes_inventory` returns the
// descriptor table (builtins plus every known CLI, its family, capabilities and
// env prefix), so the page keeps no copy of the known CLIs. Probing is two
// commands: `agent_runtimes_probe` for one SSH host and
// `agent_runtimes_probe_local` for this machine. Results are cached in
// `srs.runtimes.cache.v1` for thirty minutes; an offline host shows its cached
// rows labelled as offline and is never probed.
//
// Dispatching reuses the old compose form (same field ids, byte limits and
// agent_start request), prefilled from the selected runtime.

(function () {
  const CACHE_KEY = 'srs.runtimes.cache.v1';
  const CACHE_TTL_MS = 30 * 60 * 1000;
  // Runtime model lists are fetched through `agent_runtime_models`. The backend
  // keeps no cache, so the page caches per host + runtime for 30 minutes in
  // localStorage. Keys and shape are versioned so a future change can be told
  // apart from this one without dropping the whole key store.
  const MODELS_CACHE_KEY = 'srs.runtime-models.cache.v1';
  const MODELS_CACHE_TTL_MS = 30 * 60 * 1000;
  // Descriptors written before the `models` flag existed fall back to this
  // whitelist, mirroring `agent::runtime_models`.
  const MODEL_AGENTS = ['codex', 'pi', 'cursor-agent', 'qoderclicn'];
  // The dispatch dialog's "follow the terminal directory" switch is a renderer
  // preference only: no store key is added, so the Rust setting whitelist stays
  // untouched. It defaults to on; a host without a usable terminal turns the
  // switch off for that dialog instead of silently falling back.
  const DISPATCH_FOLLOW_KEY = 'srs.dispatch.followTerminal';
  const AGENTS = ['pi', 'codex', 'claude', 'cursor-agent', 'qoderclicn', 'custom'];
  const KINDS = ['codex', 'pi', 'custom'];
  const PROMPT_MAX_BYTES = 49152;
  const PROMPT_MAX_ESCAPED_BYTES = 49152;
  // Profile editor limits, mirroring the backend validation in
  // `agent/profiles.rs` so a rejected save is explained before the IPC call.
  const PROFILE_NAME_MAX_CHARS = 64;
  const PROFILE_DESCRIPTION_MAX_CHARS = 500;
  const PROFILE_MODEL_MAX_BYTES = 128;
  const PROFILE_CWD_MAX_BYTES = 4096;
  const PROFILE_TIMEOUT_MAX_SEC = 86400;
  const PROFILE_INSTRUCTIONS_MAX_BYTES = 16384;
  const SANDBOXES = ['workspace-write', 'read-only'];
  const SHELLS = ['posix', 'cmd', 'powershell'];
  // The adapter id -> i18n label key, shared by the profile card tag and the
  // dispatch dialog's profile line.
  const AGENT_KEYS = {
    codex: 'agents.agent.codex',
    pi: 'agents.agent.pi',
    claude: 'agents.agent.claude',
    'cursor-agent': 'agents.agent.cursor',
    qoderclicn: 'agents.agent.qoder',
    custom: 'agents.agent.custom',
  };
  // Same backend restriction as the runtime config: one executable path plus
  // fixed args, never a shell line.
  const SHELL_META = /[;|&><$`\r\n]/;
  const LOCAL_ID = 'local';

  const agentsApi = () => (window.api && window.api.agents) || null;
  const runtimesApi = () => (window.api && window.api.runtimes) || null;
  const profilesApi = () => (window.api && window.api.profiles) || null;
  const storage = () => {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch { /* storage disabled by the platform */ }
    return null;
  };
  const pageVisible = () => !(document && document.hidden === true);
  const pageShown = () => {
    if (!pageVisible()) return false;
    const view = $('#view-agents');
    return !view || view.hidden !== true;
  };
  const isMini = () => {
    const body = document && document.body;
    return !!(body && body.classList && typeof body.classList.contains === 'function'
      && body.classList.contains('mini'));
  };

  const errorText = (error) => {
    if (typeof App.errFrom === 'function') {
      const detail = App.errFrom(error);
      if (detail && detail.message) return detail.message;
    }
    if (error && error.message != null) return String(error.message);
    return error == null ? '' : String(error);
  };

  const summarize = (text, max = 120) => {
    const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    const characters = Array.from(flat);
    if (characters.length <= max) return flat;
    return characters.slice(0, max).join('') + '…';
  };

  const utf8Length = (text) => {
    const value = String(text == null ? '' : text);
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length;
    return encodeURIComponent(value).replace(/%[0-9A-F]{2}/gi, 'x').length;
  };
  const nonEmpty = (value) => (typeof value === 'string' && value ? value : null);
  // The executable name of a command or path, for matching a custom runtime's
  // command against a detected entry. Both separators are handled because a
  // custom command may be a Windows path, and `.exe`/`.cmd` wrappers are
  // stripped so `C:\bin\codex.cmd` matches the detected `codex`.
  const executableBase = (value) => {
    const text = String(value == null ? '' : value).trim().replace(/[\\/]+$/, '');
    const base = text.split(/[\\/]/).pop() || '';
    return base.replace(/\.(exe|cmd|bat|ps1)$/i, '');
  };

  const optionLabel = (connection) => {
    const user = connection.username || '';
    const host = connection.host || '';
    const endpoint = host ? `${user ? user + '@' : ''}${host}` : (connection.name || connection.id);
    return connection.name ? `${connection.name} · ${endpoint}` : endpoint;
  };

  // One inventory descriptor, as the page reads it. The backend descriptor has
  // no `builtin` flag: the legacy `builtins` inventory is what says which
  // descriptors `agent.run` can dispatch today, so membership is the test.
  const normalizeDescriptor = (record, builtinKeys) => {
    if (!record || typeof record !== 'object') return null;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const command = typeof record.command === 'string' ? record.command.trim() : '';
    if (!id || !command) return null;
    return {
      id,
      name: typeof record.name === 'string' && record.name ? record.name : id,
      command,
      family: typeof record.family === 'string' ? record.family : '',
      builtin: !!(builtinKeys && (builtinKeys.has(command) || builtinKeys.has(id))),
      dispatchable: record.dispatchable === true,
      structured: record.structured === true,
      // The backend descriptor says whether this runtime can list models.
      // Older descriptors have no flag, so the fixed whitelist stands in.
      models: typeof record.models === 'boolean' ? record.models : MODEL_AGENTS.includes(id),
      capabilities: Array.isArray(record.capabilities)
        ? record.capabilities.map((capability) => String(capability)).filter((capability) => capability !== '')
        : [],
      minVersion: typeof record.minVersion === 'string' ? record.minVersion : null,
      envPrefix: typeof record.envPrefix === 'string' ? record.envPrefix : null,
    };
  };

  const normalizeEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const cmd = typeof entry.cmd === 'string' ? entry.cmd.trim() : '';
    if (!cmd) return null;
    return {
      cmd,
      path: typeof entry.path === 'string' ? entry.path : '',
      version: typeof entry.version === 'string' ? entry.version : '',
      // Which pass found the CLI: `path`, `loginShell` or `local`. Older cache
      // entries have none, which the page shows as unknown.
      source: typeof entry.source === 'string' ? entry.source : '',
    };
  };

  const normalizeCustom = (record) => {
    if (!record || typeof record !== 'object') return null;
    if (typeof record.id !== 'string' || !record.id) return null;
    const kind = KINDS.includes(record.kind) ? record.kind : 'custom';
    const args = Array.isArray(record.args)
      ? record.args.map((arg) => String(arg)).filter((arg) => arg !== '')
      : typeof record.args === 'string' && record.args.trim()
        ? record.args.trim().split(/\s+/)
        : [];
    return {
      id: record.id,
      hostId: typeof record.hostId === 'string' ? record.hostId : '',
      name: typeof record.name === 'string' && record.name ? record.name : record.id,
      kind,
      command: typeof record.command === 'string' ? record.command : '',
      args,
      cwd: typeof record.cwd === 'string' && record.cwd ? record.cwd : null,
      timeoutSec: Number.isInteger(record.timeoutSec) ? record.timeoutSec : null,
    };
  };

  // One stored Agent Profile (`agent-profiles.json`). Every optional field may
  // be absent; `revision` is the backend's counter and is display-only.
  const normalizeProfile = (record) => {
    if (!record || typeof record !== 'object') return null;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!id || !name) return null;
    const agent = AGENTS.includes(record.agent) ? record.agent : 'custom';
    const text = (value) => (typeof value === 'string' && value ? value : '');
    return {
      id,
      name,
      description: text(record.description),
      agent,
      model: text(record.model),
      sandbox: SANDBOXES.includes(record.sandbox) ? record.sandbox : 'workspace-write',
      shell: SHELLS.includes(record.shell) ? record.shell : 'posix',
      cwd: text(record.cwd),
      timeoutSec: Number.isInteger(record.timeoutSec) ? record.timeoutSec : null,
      customCommand: text(record.customCommand),
      instructions: text(record.instructions),
      revision: Number.isInteger(record.revision) ? record.revision : 0,
    };
  };

  const agentLabel = (agent) => (AGENT_KEYS[agent] ? t(AGENT_KEYS[agent]) : String(agent || ''));

  // One entry of a runtime model list. The backend answers `{id, label?,
  // provider?}`; an id alone is enough to offer a choice.
  const normalizeModel = (record) => {
    if (typeof record === 'string') {
      const id = record.trim();
      return id ? { id, label: id } : null;
    }
    if (!record || typeof record !== 'object') return null;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!id) return null;
    const label = typeof record.label === 'string' && record.label.trim() ? record.label.trim() : id;
    const model = { id, label };
    if (typeof record.provider === 'string' && record.provider.trim()) {
      model.provider = record.provider.trim();
    }
    return model;
  };

  const normalizeModels = (list) => {
    if (!Array.isArray(list)) return [];
    return list.map(normalizeModel).filter(Boolean);
  };

  // Pi lists models as `{ id: '<provider>/<model>', label: '<model>',
  // provider }`. Passing the bare label lets Pi's CLI resolve the provider
  // from the configured credentials; passing `provider/model` pins that
  // provider explicitly and fails when it has no key of its own. Other lists
  // (Codex, Cursor, Qoder) can carry a provider too without being
  // `provider/label`, so only that exact shape is treated as Pi's.
  const isProviderModel = (model) => {
    if (!model) return false;
    const provider = typeof model.provider === 'string' ? model.provider : '';
    const label = typeof model.label === 'string' ? model.label : '';
    if (!provider || !label) return false;
    return model.id === provider + '/' + label;
  };

  // The value a picked model writes into a model input or saves as
  // profile.model: Pi's provider-prefixed entries collapse to their bare
  // label, every other list keeps the real scheduling id.
  const modelPickValue = (model) => {
    if (!model) return '';
    return isProviderModel(model) ? model.label : model.id;
  };

  // The tooltip name for a model entry, without repeating Pi's
  // `provider/model` prefix next to the provider tag.
  const modelDisplayTitle = (model) => {
    if (!model) return '';
    const name = isProviderModel(model) ? model.label : model.id;
    return model.provider ? name + ' · ' + model.provider : name;
  };

  // A model value stored before Pi picks used the bare label may still carry
  // `provider/model`. Only an exact id match in the loaded snapshot maps to
  // its label; an unknown value (or an unloaded/offline snapshot) is kept
  // verbatim instead of guessing with string splitting, because model ids may
  // legitimately contain '/'.
  const normalizeStoredModel = (snapshot, value) => {
    const raw = String(value == null ? '' : value).trim();
    if (!raw || !snapshot || !Array.isArray(snapshot.models)) return raw;
    const match = snapshot.models.find((model) => model && model.id === raw && isProviderModel(model));
    return match ? match.label : raw;
  };

  // The persisted model cache: `{version: 1, hosts: {[hostId]: {[agent]:
  // {at, models}}}}`. Anything malformed is dropped rather than trusted.
  const loadModelsCache = () => {
    const empty = { version: 1, hosts: {} };
    const store = storage();
    if (!store) return empty;
    let raw;
    try { raw = store.getItem(MODELS_CACHE_KEY); } catch { return empty; }
    if (typeof raw !== 'string' || !raw) return empty;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return empty; }
    if (!parsed || typeof parsed !== 'object' || !parsed.hosts || typeof parsed.hosts !== 'object') return empty;
    const hosts = {};
    for (const [hostId, byAgent] of Object.entries(parsed.hosts)) {
      if (!hostId || !byAgent || typeof byAgent !== 'object') continue;
      const clean = {};
      for (const [agent, entry] of Object.entries(byAgent)) {
        if (!agent || !entry || typeof entry !== 'object') continue;
        if (!Number.isFinite(entry.at) || !Array.isArray(entry.models)) continue;
        clean[agent] = { at: entry.at, models: normalizeModels(entry.models) };
      }
      if (Object.keys(clean).length) hosts[hostId] = clean;
    }
    return { version: 1, hosts };
  };

  const loadCache = () => {
    const store = storage();
    if (!store) return {};
    let raw;
    try { raw = store.getItem(CACHE_KEY); } catch { return {}; }
    if (typeof raw !== 'string' || !raw) return {};
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return {}; }
    const hosts = parsed && typeof parsed === 'object' && parsed.hosts && typeof parsed.hosts === 'object'
      ? parsed.hosts
      : {};
    const cache = {};
    for (const [hostId, value] of Object.entries(hosts)) {
      if (!hostId || !value || typeof value !== 'object') continue;
      if (!Number.isFinite(value.at) || !Array.isArray(value.entries)) continue;
      cache[hostId] = {
        at: value.at,
        entries: value.entries.map(normalizeEntry).filter(Boolean),
      };
    }
    return cache;
  };

  const runtimes = {
    hostId: null,
    custom: [],
    customError: null,
    // Stored Agent Profiles (`agent-profiles.json`), in file order.
    profiles: [],
    profilesError: null,
    // The profile the open dispatch dialog names (`null` when None). It is the
    // request's `profileId` and the source of the instructions-size guard; the
    // form fields hold the merged values the request sends explicitly.
    _dispatchProfile: null,
    // Explicit member Profile ids the local leader may delegate to (P1
    // Squad-lite). Empty for remote hosts and for a plain dispatch; reset on
    // open and close so a dialog never inherits a previous selection.
    _dispatchDelegates: [],
    _editingProfile: null,
    _profileOpen: false,
    _profilesLoading: null,
    // Every list request takes a ticket. A reply that is no longer the newest
    // ticket is ignored, so a slow pre-save read cannot overwrite the list a
    // save just reloaded.
    _profileGeneration: 0,
    // The backend descriptor table (`agent_runtimes_inventory`), in its order.
    _inventory: [],
    _cache: loadCache(),
    _probing: null,
    _status: null,
    _error: '',
    // A failed inventory load is not a per-host action error: switching hosts
    // must not hide the fact that the page has no descriptors at all.
    _inventoryError: '',
    _selectedKey: null,
    _daemon: null,
    _editing: null,
    _dispatch: null,
    _addOpen: false,
    _dispatchOpen: false,
    _starting: false,
    _tableKey: '',
    _followPref: true,
    _dispatchFollow: false,
    _followBlocked: false,
    _cwdOff: null,
    _cwdHost: null,
    // Model lists: cached per host + runtime, with a per-key ticket so a slow
    // reply can never overwrite the selection or host that replaced it.
    _modelCache: loadModelsCache(),
    _modelStates: {},
    _modelTickets: {},
    _modelInflight: {},
    _modelGeneration: 0,
    _profileModelKey: null,
    _dispatchModelKey: null,
    _profileModelMenuOpen: false,
    _dispatchModelMenuOpen: false,
    // Inline model menu on an agent-table row / expanded runtime model list.
    _modelMenuProfileId: null,
    _modelMenuHostId: null,
    _modelMenuFilter: '',
    _modelMenuHandle: null,
    _modelMenuPortal: null,
    _modelMenuPositionPending: false,
    _viewportListenersBound: false,
    _runtimeModelsOpen: null,
    _runtimeModelsOpenHost: null,
    // Management subview and search boxes (local state, not persisted).
    _view: 'agents',
    _agentSearch: '',
    _recentSearch: '',
    _runtimeSearch: '',

    // ---------- hosts / cache ----------
    connections() {
      return App.state && Array.isArray(App.state.connections) ? App.state.connections : [];
    },

    isConnected(hostId) {
      if (!hostId || hostId === LOCAL_ID) return false;
      const session = App.state && App.state.sessions ? App.state.sessions[hostId] : null;
      return !!(session && session.state === 'connected');
    },

    isLocal(hostId) {
      return hostId === LOCAL_ID;
    },

    // P0.2: the local machine dispatches only when the user turned it on in
    // Settings. Probing stays unconditional (the local chip always probes):
    // this gate is about execution, not inventory.
    localHostEnabled() {
      return !!(App.state && App.state.localHostEnabled === true);
    },

    // Whether this host can be probed at all: the local machine always can, a
    // remote host only while its session is up.
    canProbe(hostId) {
      if (!hostId) return false;
      return this.isLocal(hostId) || this.isConnected(hostId);
    },

    currentHostId() {
      const ids = this.connections().map((connection) => connection && connection.id).filter(Boolean);
      if (this.hostId && (this.hostId === LOCAL_ID || ids.includes(this.hostId))) return this.hostId;
      const active = App.state && App.state.activeId;
      if (active && ids.includes(active)) return active;
      const connected = ids.find((id) => this.isConnected(id));
      if (connected) return connected;
      if (App.state && App.state.localActive) return LOCAL_ID;
      return ids[0] || LOCAL_ID;
    },

    hostName(hostId) {
      if (this.isLocal(hostId)) return t('local.hostName');
      const match = this.connections().find((connection) => connection && connection.id === hostId);
      return match ? (match.name || match.host || match.id) : hostId;
    },

    cacheFor(hostId) {
      return this._cache[hostId] || null;
    },

    cacheFresh(hostId) {
      const entry = this.cacheFor(hostId);
      return !!entry && Date.now() - entry.at < CACHE_TTL_MS;
    },

    remember(hostId, entries) {
      this._cache[hostId] = { at: Date.now(), entries };
      const store = storage();
      if (!store) return;
      const hosts = {};
      for (const [id, value] of Object.entries(this._cache)) {
        hosts[id] = {
          at: value.at,
          entries: value.entries.map((entry) => ({
            cmd: entry.cmd,
            path: entry.path,
            version: entry.version,
            source: entry.source,
          })),
        };
      }
      try { store.setItem(CACHE_KEY, JSON.stringify({ version: 1, hosts })); } catch { /* quota */ }
    },

    // ---------- runtime models (list + 30-minute cache) ----------
    descriptorFor(agent) {
      return this._inventory.find((descriptor) => descriptor.id === agent
        || descriptor.command === agent) || null;
    },

    // Mirrors the backend: only runtimes that list models get called. The
    // descriptor's `models` flag wins when present; the whitelist covers
    // descriptors produced before that flag existed.
    supportsModels(agent) {
      if (!agent || agent === 'custom') return false;
      const descriptor = this.descriptorFor(agent);
      if (descriptor) return descriptor.models === true;
      return MODEL_AGENTS.includes(agent);
    },

    modelKey(hostId, agent) {
      return String(hostId || '') + '|' + String(agent || '');
    },

    modelCacheFor(hostId, agent) {
      const byAgent = this._modelCache && this._modelCache.hosts
        ? this._modelCache.hosts[hostId]
        : null;
      const entry = byAgent ? byAgent[agent] : null;
      if (!entry || !Number.isFinite(entry.at) || !Array.isArray(entry.models)) return null;
      return entry;
    },

    modelCacheFresh(hostId, agent) {
      const entry = this.modelCacheFor(hostId, agent);
      return !!entry && Date.now() - entry.at < MODELS_CACHE_TTL_MS;
    },

    modelCacheMinutes(at) {
      if (!Number.isFinite(at)) return 0;
      return Math.max(0, Math.floor((Date.now() - at) / 60000));
    },

    rememberModels(hostId, agent, models, at = Date.now()) {
      if (!this._modelCache || typeof this._modelCache !== 'object') {
        this._modelCache = { version: 1, hosts: {} };
      }
      if (!this._modelCache.hosts || typeof this._modelCache.hosts !== 'object') {
        this._modelCache.hosts = {};
      }
      if (!this._modelCache.hosts[hostId] || typeof this._modelCache.hosts[hostId] !== 'object') {
        this._modelCache.hosts[hostId] = {};
      }
      this._modelCache.hosts[hostId][agent] = { at, models: normalizeModels(models) };
      const store = storage();
      if (!store) return;
      try {
        store.setItem(MODELS_CACHE_KEY, JSON.stringify({
          version: 1,
          hosts: this._modelCache.hosts,
        }));
      } catch { /* quota or storage disabled */ }
    },

    // Snapshot for UI consumers. Never triggers I/O: `fetchModels` does that.
    modelSnapshot(hostId, agent) {
      const host = hostId || this.currentHostId();
      const base = {
        hostId: host,
        agent,
        models: [],
        at: null,
        fromCache: false,
        error: null,
      };
      if (!host || !this.supportsModels(agent)) {
        return { ...base, status: 'unsupported' };
      }
      const key = this.modelKey(host, agent);
      const state = this._modelStates[key];
      if (state) {
        if (state.status !== 'loading' && state.status !== 'error' && state.at != null
          && Date.now() - state.at >= MODELS_CACHE_TTL_MS) {
          // The 30-minute cache expired; keep the last list available (with a
          // cache marker) until a new fetch replaces it.
          return { ...state, fromCache: true };
        }
        return { ...state };
      }
      const cached = this.modelCacheFor(host, agent);
      if (cached) {
        return {
          ...base,
          status: cached.models.length ? 'ok' : 'empty',
          models: cached.models.slice(),
          at: cached.at,
          fromCache: true,
        };
      }
      return { ...base, status: 'idle' };
    },

    // What a stored model value shows in an editor, dispatch form or row chip.
    // A legacy Pi `provider/model` value collapses to the bare label only when
    // the loaded model snapshot has that exact provider-prefixed entry; an
    // offline or not-yet-loaded snapshot leaves the value untouched.
    modelValueForDisplay(hostId, agent, value) {
      const raw = String(value == null ? '' : value).trim();
      if (!raw || agent === 'custom') return raw;
      return normalizeStoredModel(this.modelSnapshot(hostId, agent), raw);
    },

    // In-flight dedupe is per host|agent. Each request carries a ticket: if the
    // dialog closed, the host/runtime changed, or a forced refresh started a
    // newer request, the late reply sees a different ticket and is discarded
    // without touching state or cache.
    fetchModels(hostId, agent, options = {}) {
      const force = !!(options && options.force === true);
      const host = hostId || this.currentHostId();
      const key = this.modelKey(host, agent);
      if (!host || !agent || !this.supportsModels(agent)) {
        const unsupported = {
          status: 'unsupported', hostId: host, agent, models: [], at: null, fromCache: false, error: null,
        };
        if (host && agent) this._modelStates[key] = unsupported;
        this.renderModelConsumers();
        return Promise.resolve({ ...unsupported });
      }
      if (!force && this._modelInflight[key]) return this._modelInflight[key];
      if (!force && this.modelCacheFresh(host, agent)) {
        const cached = this.modelCacheFor(host, agent);
        const snapshot = {
          status: cached.models.length ? 'ok' : 'empty',
          hostId: host,
          agent,
          models: cached.models.slice(),
          at: cached.at,
          fromCache: true,
          error: null,
        };
        this._modelStates[key] = snapshot;
        this.renderModelConsumers();
        return Promise.resolve({ ...snapshot, models: snapshot.models.slice() });
      }
      const cached = this.modelCacheFor(host, agent);
      const ticket = ++this._modelGeneration;
      this._modelTickets[key] = ticket;
      this._modelStates[key] = {
        status: 'loading',
        hostId: host,
        agent,
        models: cached ? cached.models.slice() : [],
        at: cached ? cached.at : null,
        fromCache: !!cached,
        error: null,
      };
      this.renderModelConsumers();
      const task = (async () => {
        try {
          // Yield once before calling the bridge so a synchronous throw can
          // never run the finally block before `task` is assigned below.
          const result = await Promise.resolve().then(() => {
            const api = runtimesApi();
            if (!api || typeof api.models !== 'function') {
              throw new Error(t('agents.err.unavailable'));
            }
            return api.models(String(host), String(agent));
          });
          if (this._modelTickets[key] !== ticket) {
            return { status: 'stale', hostId: host, agent, models: [], at: null, fromCache: false, error: null };
          }
          const raw = Array.isArray(result) ? result
            : result && Array.isArray(result.models) ? result.models : [];
          const models = normalizeModels(raw);
          if (models.length === 0) {
            const empty = {
              status: 'empty', hostId: host, agent, models: [], at: null, fromCache: false, error: null,
            };
            this._modelStates[key] = empty;
            this.renderModelConsumers();
            return { ...empty };
          }
          const at = Date.now();
          this.rememberModels(host, agent, models, at);
          const snapshot = {
            status: 'ok',
            hostId: host,
            agent,
            models,
            at,
            fromCache: false,
            error: null,
          };
          this._modelStates[key] = snapshot;
          this.renderModelConsumers();
          return { ...snapshot, models: snapshot.models.slice() };
        } catch (error) {
          if (this._modelTickets[key] !== ticket) {
            return { status: 'stale', hostId: host, agent, models: [], at: null, fromCache: false, error: null };
          }
          const fallback = this.modelCacheFor(host, agent);
          const snapshot = {
            status: 'error',
            hostId: host,
            agent,
            models: fallback ? fallback.models.slice() : [],
            at: fallback ? fallback.at : null,
            fromCache: !!fallback,
            error: errorText(error),
          };
          this._modelStates[key] = snapshot;
          this.renderModelConsumers();
          return { ...snapshot, models: snapshot.models.slice() };
        } finally {
          if (this._modelInflight[key] === task) delete this._modelInflight[key];
        }
      })();
      this._modelInflight[key] = task;
      return task;
    },

    invalidateModelKey(key) {
      if (!key) return;
      const state = this._modelStates[key];
      if (state && state.status === 'loading') delete this._modelStates[key];
      delete this._modelTickets[key];
      delete this._modelInflight[key];
    },

    invalidateModelsForHost(hostId) {
      if (!hostId) return;
      const prefix = String(hostId) + '|';
      const keys = new Set([
        ...Object.keys(this._modelTickets),
        ...Object.keys(this._modelInflight),
        ...Object.keys(this._modelStates),
      ]);
      for (const key of keys) {
        if (key.startsWith(prefix)) this.invalidateModelKey(key);
      }
    },

    // Notify every surface that shows model state. Dialog menus and the rows
    // that display a model chip follow the same snapshot, so a late reply is
    // reflected everywhere or nowhere.
    renderModelConsumers() {
      if (this._profileOpen) this.renderProfileModelUI();
      if (this._dispatchOpen) this.renderDispatchModelUI();
      if (this._view === 'agents' || this._view === 'recent') {
        // A late model reply updates the open dropdown in place so the filter
        // input keeps focus and its selection instead of rebuilding the table.
        if (!this.updateAgentModelMenu()) {
          this.renderProfiles();
          this.renderRecent();
        }
      }
      if (this._view === 'runtimes') {
        this._tableKey = '';
        this.renderTable();
        this.renderSummary();
      }
      this.renderNav();
    },

    // ---------- rows ----------
    tasks() {
      const center = App.tasks;
      if (!center || typeof center.taskSnapshot !== 'function') return [];
      const snapshot = center.taskSnapshot();
      return Array.isArray(snapshot) ? snapshot : [];
    },

    hostTasks(hostId) {
      return this.tasks().filter((task) => task && task.hostId === hostId);
    },

    runtimeTasks(row) {
      const all = this.hostTasks(row.hostId);
      if (row.source === 'builtin') return all.filter((task) => task.agent === row.kind);
      // A detected row's `kind` is the adapter id the task record names
      // (claude, cursor-agent, qoderclicn), so its statistics are not empty.
      if (row.source === 'detected') return all.filter((task) => task.agent === row.kind);
      if (row.source === 'custom') {
        // A custom task record only names the adapter, so attribute the host's
        // custom tasks only when this host has exactly one custom runtime.
        const customs = this.customRows(row.hostId);
        if (customs.length !== 1) return [];
        return all.filter((task) => task.agent === 'custom');
      }
      return [];
    },

    taskStats(row) {
      const tasks = this.runtimeTasks(row);
      if (tasks.length === 0) return { recent: '', week: '' };
      const stamps = tasks
        .map((task) => task.finishedAt || task.startedAt || 0)
        .filter((stamp) => stamp > 0)
        .sort((a, b) => b - a);
      const recent = stamps.length ? this.relative(stamps[0]) : '';
      const week = stamps.filter((stamp) => Date.now() - stamp <= 7 * 24 * 60 * 60 * 1000).length;
      return { recent, week: String(week) };
    },

    relative(ms) {
      if (App.tasks && typeof App.tasks.relativeTime === 'function') return App.tasks.relativeTime(ms);
      return fmtTime(ms);
    },

    customRows(hostId) {
      return this.custom
        .filter((record) => record.hostId === hostId)
        .map((record) => ({
          key: 'custom:' + record.id,
          id: record.id,
          source: 'custom',
          kind: record.kind,
          name: record.name,
          command: record.command,
          args: record.args,
          cwd: record.cwd,
          timeoutSec: record.timeoutSec,
          hostId,
          dispatchable: !this.isLocal(hostId) || this.localHostEnabled(),
          editable: true,
          models: false,
          record,
        }));
    },

    rows(hostId = this.currentHostId()) {
      const cache = this.cacheFor(hostId);
      const entries = cache ? cache.entries : [];
      const local = this.isLocal(hostId);
      const connected = this.isConnected(hostId);
      const probed = !!cache;
      // A disconnected remote is offline whatever the cache says; local rows
      // answer from the local probe and stay unknown until one ran.
      const healthOf = (found) => {
        if (!hostId) return 'unknown';
        if (!local && !connected) return 'offline';
        if (!probed) return 'unknown';
        return found ? 'online' : 'missing';
      };
      const rows = [];
      for (const descriptor of this._inventory) {
        const entry = entries.find((item) => item.cmd === descriptor.command) || null;
        // Only runtimes actually installed on this host are listed. A built-in
        // descriptor whose command no probe found is hidden; its adapter still
        // exists in the backend, but offering it here would suggest a CLI is
        // present when it is not.
        if (!entry) continue;
        if (descriptor.builtin) {
          rows.push({
            key: 'builtin:' + descriptor.id,
            source: 'builtin',
            kind: descriptor.id,
            name: descriptor.name,
            command: descriptor.command,
            family: descriptor.family,
            capabilities: descriptor.capabilities,
            models: descriptor.models === true,
            args: [],
            cwd: null,
            timeoutSec: null,
            hostId,
            local,
            dispatchable: !local || this.localHostEnabled(),
            editable: false,
            entry,
            health: healthOf(true),
          });
          continue;
        }
        // Any other descriptor appears once a probe found its command. A
        // dispatchable descriptor (claude, cursor-agent, qoderclicn) uses its
        // adapter id as the agent kind; a detect-only one (gemini) stays
        // read-only.
        rows.push({
          key: 'detected:' + descriptor.id,
          source: 'detected',
          kind: descriptor.id,
          name: descriptor.name,
          command: descriptor.command,
          family: descriptor.family,
          capabilities: descriptor.capabilities,
          models: descriptor.models === true,
          args: [],
          cwd: null,
          timeoutSec: null,
          hostId,
          local,
          dispatchable: descriptor.dispatchable === true && (!local || this.localHostEnabled()),
          editable: false,
          entry,
          health: healthOf(true),
        });
      }
      for (const row of this.customRows(hostId)) {
        const entry = entries.find((item) => item.cmd === row.command
          || executableBase(item.cmd) === executableBase(row.command)
          || (item.path && executableBase(item.path) === executableBase(row.command)))
          || null;
        row.entry = entry;
        row.capabilities = [];
        row.models = false;
        // The probe only runs the fixed candidate table. A custom command
        // outside that table was never looked for, so "missing" would be a
        // claim the probe cannot support; show unknown instead.
        const probeable = this._inventory.some((descriptor) =>
          executableBase(descriptor.command) === executableBase(row.command));
        row.health = entry
          ? healthOf(true)
          : (probeable ? healthOf(false) : (healthOf(false) === 'missing' ? 'unknown' : healthOf(false)));
        rows.push(row);
      }
      return rows;
    },

    rowByKey(key, hostId) {
      return this.rows(hostId).find((row) => row.key === key) || null;
    },

    // ---------- lifecycle ----------
    async onShow() {
      if (isMini()) return;
      this.hostId = this.currentHostId();
      try {
        if (App.connections && typeof App.connections.refresh === 'function') {
          await App.connections.refresh();
        }
      } catch { /* keep the connection list already in state */ }
      this.hostId = this.currentHostId();
      await Promise.all([this.loadCustom(), this.loadInventory(), this.loadProfiles()]);
      await this.refreshDaemon();
      this.render();
      const hostId = this.currentHostId();
      if (!this.canProbe(hostId)) return;
      if (!this.cacheFresh(hostId)) {
        await this.probe(hostId, { force: false });
      } else {
        this.setStatus('runtimes.cacheHit', { time: fmtTime(this.cacheFor(hostId).at) });
      }
    },

    onHide() {
      this.closeDispatch();
      this.closeAdd();
      this.closeProfile();
      this.closeModelMenus();
      this._runtimeModelsOpen = null;
      this._runtimeModelsOpenHost = null;
      this._tableKey = '';
    },

    onSessionChange(hostId) {
      if (!pageShown()) return;
      const selected = this.currentHostId();
      if (hostId && hostId === selected && this.canProbe(hostId) && !this.cacheFresh(hostId)) {
        this.probe(hostId, { force: false }).catch(() => {});
      } else {
        this.render();
      }
    },

    onLocaleChanged() {
      this._tableKey = '';
      this.render();
    },

    // Settings flipped the local-host switch. Repaint the host list and the
    // rows in place; an open dispatch form keeps what the user typed.
    refresh() {
      if (this._dispatchOpen) {
        this.fillHosts();
        this.bindDispatchCwd();
      }
      this._tableKey = '';
      this.render();
    },

    setStatus(key, params) {
      this._status = key ? { key, params: params || null } : null;
      this.renderStatus();
    },

    async refreshDaemon() {
      const api = window.api && window.api.agentService;
      if (!api || typeof api.status !== 'function') return;
      try {
        this._daemon = await api.status();
      } catch {
        this._daemon = null;
      }
      this.renderDaemon();
    },

    async loadCustom() {
      const api = runtimesApi();
      if (!api || typeof api.list !== 'function') {
        this.custom = [];
        this.customError = null;
        return;
      }
      try {
        const listed = await api.list();
        const list = Array.isArray(listed) ? listed
          : listed && Array.isArray(listed.runtimes) ? listed.runtimes : [];
        this.custom = list.map(normalizeCustom).filter(Boolean);
        // A corrupt or too-new agent-runtimes.json answers an empty list plus
        // an error. Showing "no custom runtimes" would hide a file the user
        // has to fix before saving anything.
        this.customError = listed && !Array.isArray(listed) && listed.error
          ? String(listed.error)
          : null;
      } catch (error) {
        this.customError = errorText(error);
      }
    },

    // Profiles are local configuration (`agent-profiles.json`), not host state,
    // so they load once per page entry regardless of the selected host. A file
    // that cannot be used answers an empty list plus `error`; the strip shows
    // that error instead of pretending nothing is configured.
    async loadProfiles() {
      // One list request at a time: init and onShow both ask at start-up.
      if (this._profilesLoading) return this._profilesLoading;
      const generation = ++this._profileGeneration;
      const task = (async () => {
        const api = profilesApi();
        if (!api || typeof api.list !== 'function') {
          if (generation !== this._profileGeneration) return;
          this.profiles = [];
          this.profilesError = t('profiles.err.unavailable');
          this.renderProfiles();
          this.renderRecent();
          this.renderNav();
          return;
        }
        try {
          const listed = await api.list();
          // A save/delete started after this request asked for a newer list;
          // this reply is older than the store and must not win.
          if (generation !== this._profileGeneration) return;
          const list = Array.isArray(listed) ? listed
            : listed && Array.isArray(listed.profiles) ? listed.profiles : [];
          this.profiles = list.map(normalizeProfile).filter(Boolean);
          this.profilesError = listed && !Array.isArray(listed) && listed.error
            ? String(listed.error)
            : null;
        } catch (error) {
          if (generation !== this._profileGeneration) return;
          this.profilesError = errorText(error);
        }
        // A profile that vanished (deleted in another window) cannot stay
        // selected in an open dialog.
        if (this._dispatchProfile
          && !this.profiles.some((profile) => profile.id === this._dispatchProfile.id)) {
          this._dispatchProfile = null;
          if (this._dispatchOpen) {
            this.fillProfileSelect(null);
            this.applyProfileHint(null);
            this.renderDispatchRuntimeLine();
          }
        }
        // Candidates and pruned selections follow the refreshed profile list.
        if (this._dispatchOpen) this.renderDelegates();
        this.renderProfiles();
        this.renderRecent();
        this.renderNav();
      })().finally(() => {
        // Only the request that still owns the slot clears it; an older one
        // finishing late must not detach a newer in-flight request.
        if (this._profilesLoading === task) this._profilesLoading = null;
      });
      this._profilesLoading = task;
      return task;
    },

    // Read the store again even when a list request is already in flight.
    // `save`/`delete` finish inside the store before this call, so the request
    // it starts is truth; the older in-flight reply is dropped by generation.
    async reloadProfiles() {
      this._profilesLoading = null;
      return this.loadProfiles();
    },

    // The descriptor table is the backend's, not a copy kept here. A failed
    // load is an error the page shows: an empty list would look like a build
    // that knows no runtimes at all.
    async loadInventory() {
      const api = runtimesApi();
      if (!api || typeof api.inventory !== 'function') {
        this._inventory = [];
        this._inventoryError = t('agents.err.unavailable');
        this.renderError();
        return;
      }
      try {
        const payload = await api.inventory();
        const builtins = payload && Array.isArray(payload.builtins) ? payload.builtins : [];
        const list = payload && Array.isArray(payload.runtimes) ? payload.runtimes : [];
        // The descriptor has no `builtin` flag: the legacy inventory names the
        // descriptors `agent.run` dispatches to, by kind and by command.
        const builtinKeys = new Set();
        for (const entry of builtins) {
          if (!entry || typeof entry !== 'object') continue;
          if (typeof entry.command === 'string' && entry.command) builtinKeys.add(entry.command);
          if (typeof entry.kind === 'string' && entry.kind) builtinKeys.add(entry.kind);
        }
        this._inventory = list.map((entry) => normalizeDescriptor(entry, builtinKeys)).filter(Boolean);
        this._inventoryError = '';
        this._error = '';
      } catch (error) {
        this._inventory = [];
        this._inventoryError = errorText(error);
        this.renderError();
      }
    },

    // ---------- probing ----------
    // One command per kind of host: the backend runs its fixed detection
    // scripts either way, so the page never sends a command of its own.
    async probe(hostId = this.currentHostId(), options = {}) {
      const force = options.force === true;
      if (!hostId) return [];
      const local = this.isLocal(hostId);
      if (!local && !this.isConnected(hostId)) {
        const cache = this.cacheFor(hostId);
        this.setStatus(cache ? 'runtimes.offlineCache' : 'runtimes.neverProbed', cache ? { time: fmtTime(cache.at) } : null);
        this.render();
        return cache ? cache.entries : [];
      }
      if (!force && this.cacheFresh(hostId)) {
        const cache = this.cacheFor(hostId);
        this.setStatus('runtimes.cacheHit', { time: fmtTime(cache.at) });
        this.render();
        return cache.entries;
      }
      const api = runtimesApi();
      const method = local ? 'probeLocal' : 'probe';
      if (!api || typeof api[method] !== 'function') {
        this.setStatus('runtimes.probeError', { message: t('agents.err.unavailable') });
        this.render();
        return [];
      }
      if (this._probing) {
        // One probe at a time: say so instead of showing an empty host.
        this.setStatus('runtimes.probeBusy');
        this.render();
        return [];
      }
      try {
        this._probing = hostId;
        this.setStatus('runtimes.probing');
        this.render();
        const result = local ? await api.probeLocal() : await api.probe(hostId);
        // Both commands answer `{hostId, entries}`; an array is accepted too so
        // a probe payload is read the same way whichever command produced it.
        const raw = Array.isArray(result) ? result : result && Array.isArray(result.entries) ? result.entries : [];
        const entries = raw.map(normalizeEntry).filter(Boolean);
        this.remember(hostId, entries);
        const login = entries.filter((entry) => entry.source === 'loginShell').length;
        // The local pass is a login shell on POSIX too; saying so there would
        // suggest a fallback ran. Only a remote host reports the two passes.
        if (!local && login > 0) this.setStatus('runtimes.probedLogin', { count: entries.length, login });
        else this.setStatus('runtimes.probed', { count: entries.length });
        return entries;
      } catch (error) {
        this.setStatus('runtimes.probeError', { message: errorText(error) });
        return [];
      } finally {
        this._probing = null;
        this.render();
      }
    },

    selectHost(hostId) {
      // Errors belong to the host/action that produced them; switching hosts
      // must not leave a stale banner above a different runtime list.
      this._error = '';
      if (!hostId || hostId === this.hostId) {
        this.hostId = hostId || this.hostId;
        this.render();
        return;
      }
      const previousHost = this.currentHostId();
      this.closeModelMenus();
      this._runtimeModelsOpen = null;
      this._runtimeModelsOpenHost = null;
      this.invalidateModelsForHost(previousHost);
      this.hostId = hostId;
      this._selectedKey = null;
      this._status = null;
      this._tableKey = '';
      this.render();
      if (this._profileOpen) this.refreshProfileModels({ force: false });
      if (this._dispatchOpen) this.refreshDispatchModels({ force: false });
      if (this.canProbe(hostId) && !this.cacheFresh(hostId)) {
        this.probe(hostId, { force: false }).catch(() => {});
      }
    },

    // ---------- rendering ----------
    render() {
      this.renderChips();
      this.renderSub();
      this.renderDaemon();
      this.renderSummary();
      this.renderStatus();
      this.renderError();
      this.renderProfiles();
      this.renderRecent();
      this.renderTable();
      this.renderTasks();
      this.renderProps();
      this.renderNav();
      this.renderView();
    },

    renderChips() {
      const selected = this.currentHostId();
      const chips = [];
      for (const connection of this.connections()) {
        if (!connection || !connection.id) continue;
        chips.push({
          id: connection.id,
          label: connection.name || connection.host || connection.id,
          on: this.isConnected(connection.id),
        });
      }
      // The local machine can be probed like any host, so its dot is on.
      chips.push({ id: LOCAL_ID, label: t('local.hostName'), on: true, local: true });
      const fill = (wrap) => {
        if (!wrap) return;
        wrap.innerHTML = '';
        for (const chip of chips) {
          const node = el('button', {
            class: 'rt-host' + (chip.id === selected ? ' active' : ''),
            type: 'button',
            role: 'tab',
            'aria-pressed': String(chip.id === selected),
            'data-host': chip.id,
            onclick: () => this.selectHost(chip.id),
          },
            el('span', { class: 'dot' + (chip.on ? '' : ' off') }),
            el('span', {}, chip.label));
          wrap.append(node);
        }
      };
      fill($('#rt-hosts'));
      fill($('#rt-model-hosts'));
      const probe = $('#rt-model-probe');
      if (probe) {
        const cache = this.cacheFor(selected);
        probe.textContent = cache
          ? t('agents.probeMeta', { time: fmtTime(cache.at) })
          : t('runtimes.neverProbed');
      }
    },

    renderSub() {
      const sub = $('#rt-sub');
      if (!sub) return;
      const hostId = this.currentHostId();
      sub.innerHTML = '';
      const connected = this.isConnected(hostId);
      const local = this.isLocal(hostId);
      const text = local
        ? t('runtimes.subLocal')
        : !hostId ? t('runtimes.subIdle')
          : connected ? t('runtimes.sub', { host: this.hostName(hostId) })
            : t('runtimes.subOffline', { host: this.hostName(hostId) });
      sub.append(
        el('span', { class: 'dot' + (connected || local ? '' : ' off') }),
        el('span', {}, text));
    },

    renderDaemon() {
      const line = $('#rt-daemon');
      const meta = $('#rt-daemon-meta');
      if (!line) return;
      const status = this._daemon;
      const running = !!(status && status.state === 'running');
      line.textContent = running
        ? (status.owner === 'srsd' ? t('runtimes.daemonOnline') : t('runtimes.daemonApp'))
        : t('runtimes.daemonStopped');
      if (meta) {
        const cache = this.cacheFor(this.currentHostId());
        if (running) {
          meta.textContent = t('runtimes.daemonMeta', {
            pid: status.pid == null ? '—' : status.pid,
            time: cache ? fmtTime(cache.at) : t('runtimes.neverProbed'),
          });
        } else if (cache) {
          meta.textContent = t('runtimes.daemonMeta', {
            pid: status && status.pid != null ? status.pid : '—',
            time: fmtTime(cache.at),
          });
        } else {
          meta.textContent = t('runtimes.daemonMetaNoProbe');
        }
      }
    },

    renderSummary() {
      const hostId = this.currentHostId();
      const rows = this.rows();
      const set = (id, value) => {
        const node = $(id);
        if (node) node.textContent = String(value);
      };
      set('#rt-stat-total', rows.length);
      set('#rt-stat-dispatch', rows.filter((row) => row.dispatchable).length);
      // Available models are counted from this host's cache, deduplicated by
      // model id, so the summary reflects what the page actually knows.
      const byAgent = this._modelCache && this._modelCache.hosts
        ? this._modelCache.hosts[hostId]
        : null;
      const modelIds = new Set();
      if (byAgent) {
        for (const [agent, entry] of Object.entries(byAgent)) {
          if (!entry || !Array.isArray(entry.models)) continue;
          if (this.descriptorFor(agent) && !this.supportsModels(agent)) continue;
          for (const model of entry.models) if (model && model.id) modelIds.add(model.id);
        }
      }
      set('#rt-stat-models', modelIds.size);
      const running = this.hostTasks(hostId).filter((task) => task.status === 'running'
        || task.status === 'cancel_requested').length;
      set('#rt-stat-running', running);
      const notice = $('#rt-notice');
      if (notice) {
        // The detection caveat only matters when a connected host was probed;
        // the local chip has its own explanation in the status line.
        notice.hidden = this.isLocal(hostId) || !this.cacheFor(hostId);
      }
      this.renderNav();
    },

    renderStatus() {
      const slot = $('#rt-status');
      if (!slot) return;
      if (this._probing) {
        // The running probe owns the "probing" line unless this host's probe
        // was refused because another one is still in flight.
        const busy = this._status && this._status.key === 'runtimes.probeBusy';
        slot.textContent = t(busy ? 'runtimes.probeBusy' : 'runtimes.probing');
        slot.classList.toggle('busy', true);
        return;
      }
      slot.classList.toggle('busy', false);
      if (!this._status) {
        const hostId = this.currentHostId();
        const cache = this.cacheFor(hostId);
        // Local is "reachable" for this line: its probe is the local command,
        // not an SSH session.
        slot.textContent = cache
          ? (this.canProbe(hostId)
            ? t('runtimes.cacheHit', { time: fmtTime(cache.at) })
            : t('runtimes.offlineCache', { time: fmtTime(cache.at) }))
          : t('runtimes.neverProbed');
        return;
      }
      slot.textContent = t(this._status.key, this._status.params || {});
    },

    renderError() {
      const slot = $('#rt-error');
      if (!slot) return;
      const message = this._error || this._inventoryError || this.customError || '';
      slot.textContent = message;
      slot.hidden = !message;
    },

    // ---------- management subviews ----------
    setNav(node, active) {
      if (!node) return;
      node.className = 'rt-navitem' + (active ? ' active' : '');
      node.setAttribute('aria-current', active ? 'page' : 'false');
    },

    renderNav() {
      const profiles = this.profiles;
      const recent = this.recentProfiles();
      const rows = this.rows();
      const online = rows.filter((row) => row.health === 'online').length;
      const allTasks = this.tasks();
      const runningTasks = allTasks.filter((task) => task.status === 'running'
        || task.status === 'cancel_requested').length;
      const set = (id, value) => {
        const node = $('#' + id);
        if (node) node.textContent = String(value);
      };
      set('rt-nav-agents-count', profiles.length);
      set('rt-nav-recent-count', recent.length);
      set('rt-nav-runtimes-count', online + '/' + rows.length);
      set('rt-nav-tasks-count', runningTasks > 0 ? runningTasks : allTasks.length);
      this.setNav($('#rt-nav-agents'), this._view === 'agents');
      this.setNav($('#rt-nav-recent'), this._view === 'recent');
      this.setNav($('#rt-nav-runtimes'), this._view === 'runtimes');
      this.setNav($('#rt-nav-tasks'), this._view === 'tasks');
    },

    renderView() {
      const views = {
        agents: '#rt-panel-agents',
        recent: '#rt-panel-recent',
        runtimes: '#rt-panel-runtimes',
        tasks: '#rt-panel-tasks',
      };
      for (const [name, id] of Object.entries(views)) {
        const panel = $(id);
        if (panel) panel.hidden = this._view !== name;
      }
    },

    showView(view) {
      if (!['agents', 'recent', 'runtimes', 'tasks'].includes(view)) return false;
      if (this._view !== view) {
        this.closeModelMenus();
        this._runtimeModelsOpen = null;
        this._runtimeModelsOpenHost = null;
        this._view = view;
        this._tableKey = '';
      }
      this.render();
      this.refreshView(view);
      return true;
    },

    refreshView(view) {
      const hostId = this.currentHostId();
      if (view === 'agents' || view === 'recent') {
        this.loadProfiles().catch(() => {});
        if (this.canProbe(hostId) && !this.cacheFresh(hostId)) {
          this.probe(hostId, { force: false }).catch(() => {});
        }
        return;
      }
      if (view === 'runtimes') {
        if (this.canProbe(hostId) && !this.cacheFresh(hostId)) {
          this.probe(hostId, { force: false }).catch(() => {});
        }
      }
    },

    // ---------- tasks statistics ----------
    taskStamp(task) {
      if (!task || typeof task !== 'object') return 0;
      const values = [task.finishedAt, task.startedAt, task.createdAt]
        .filter((value) => Number.isFinite(value) && value > 0);
      return values.length ? Math.max(...values) : 0;
    },

    taskStatusText(status) {
      const key = 'agents.status.' + String(status || 'unknown');
      const text = t(key);
      return text === key ? String(status || '—') : text;
    },

    renderTasks() {
      const all = this.tasks();
      const running = all.filter((task) => task.status === 'running' || task.status === 'cancel_requested');
      const succeeded = all.filter((task) => task.status === 'succeeded');
      const failed = all.filter((task) => ['failed', 'timeout', 'error', 'interrupted'].includes(task.status));
      const set = (id, value) => {
        const node = $('#' + id);
        if (node) node.textContent = String(value);
      };
      set('rt-tasks-total', all.length);
      set('rt-tasks-running', running.length);
      set('rt-tasks-succeeded', succeeded.length);
      set('rt-tasks-failed', failed.length);
      const list = $('#rt-tasks-list');
      if (!list) return;
      list.innerHTML = '';
      const sorted = all.slice().sort((a, b) => this.taskStamp(b) - this.taskStamp(a));
      for (const task of sorted.slice(0, 20)) list.append(this.renderTaskRow(task));
      const empty = $('#rt-tasks-empty');
      if (empty) empty.hidden = all.length > 0;
    },

    renderTaskRow(task) {
      const stamp = this.taskStamp(task);
      const name = task.profileName || task.agent || task.command || task.id || '—';
      const host = task.hostId
        ? (this.isLocal(task.hostId)
          ? t('local.hostName')
          : (task.host || this.hostName(task.hostId)))
        : (task.host || '—');
      const status = task.status || 'unknown';
      return el('div', { class: 'task-stat-row' },
        el('div', { class: 'task-stat-cell task-stat-name', title: String(name) }, String(name)),
        el('div', { class: 'task-stat-cell task-stat-host', title: String(host) }, String(host)),
        el('div', { class: 'task-stat-cell task-stat-status' },
          el('span', { class: 'task-status ' + status }, this.taskStatusText(status))),
        el('div', { class: 'task-stat-cell task-stat-time' }, stamp ? fmtTime(stamp) : '—'));
    },

    // ---------- profiles / agent table ----------
    filterProfiles(list, query) {
      const q = String(query || '').trim().toLowerCase();
      const source = Array.isArray(list) ? list : [];
      if (!q) return source.slice();
      return source.filter((profile) => {
        if (!profile) return false;
        const haystack = [
          profile.name,
          profile.description,
          profile.agent,
          agentLabel(profile.agent),
          profile.model,
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(q);
      });
    },

    renderProfiles() {
      if (this._modelMenuProfileId
        && !this.profiles.some((profile) => profile.id === this._modelMenuProfileId)) {
        this.closeModelMenus();
      }
      this.discardAgentModelPortal('agents');
      const count = $('#rt-profiles-count');
      if (count) count.textContent = t('profiles.count', { count: this.profiles.length });
      const error = $('#rt-profiles-error');
      if (error) {
        error.textContent = this.profilesError || '';
        error.hidden = !this.profilesError;
      }
      const displayed = this.filterProfiles(this.profiles, this._agentSearch);
      const empty = $('#rt-profiles-empty');
      if (empty) {
        empty.hidden = displayed.length > 0;
        const text = $('#rt-profiles-empty-text');
        if (text) text.textContent = this.profiles.length > 0 ? t('agents.emptyFiltered') : t('profiles.empty');
      }
      const list = $('#rt-profiles-list');
      if (!list) return;
      list.innerHTML = '';
      const interactive = this._view === 'agents' ? 'agents' : null;
      for (const profile of displayed) list.append(this.renderAgentRow(profile, interactive));
      if (interactive) this.mountAgentModelMenu();
    },

    // Recent view reuses the agent table: only profiles with a task record,
    // newest activity first.
    renderRecent() {
      this.discardAgentModelPortal('recent');
      const recent = this.recentProfiles();
      const count = $('#rt-recent-count');
      if (count) count.textContent = t('profiles.count', { count: recent.length });
      const displayed = this.filterProfiles(recent.map((item) => item.profile), this._recentSearch);
      const empty = $('#rt-recent-empty');
      if (empty) {
        empty.hidden = displayed.length > 0;
        const text = $('#rt-recent-empty-text');
        if (text) text.textContent = recent.length > 0 ? t('agents.emptyFiltered') : t('agents.recent.empty');
      }
      const list = $('#rt-recent-list');
      if (!list) return;
      list.innerHTML = '';
      const interactive = this._view === 'recent' ? 'recent' : null;
      for (const profile of displayed) list.append(this.renderAgentRow(profile, interactive));
      if (interactive) this.mountAgentModelMenu();
    },

    // Model state lives on the row that opened the menu, but the host it was
    // fetched for is captured too: switching hosts invalidates the menu.
    renderAgentModelCell(profile, host, list) {
      const supports = this.supportsModels(profile.agent);
      const modelName = this.modelValueForDisplay(host, profile.agent, profile.model);
      const open = !!list && this._modelMenuProfileId === profile.id && this._modelMenuHostId === host;
      const stop = (event) => { if (event && event.stopPropagation) event.stopPropagation(); };
      const chip = el('button', {
        class: 'agent-model-chip' + (open ? ' open' : ''),
        type: 'button',
        title: t('runtimes.models.toggle'),
        'aria-haspopup': 'listbox',
        'aria-expanded': String(open),
        onclick: (event) => {
          stop(event);
          this.toggleAgentModelMenu(profile.id);
        },
      },
        el('span', { class: 'agent-model-name' }, modelName || t('runtimes.models.none')),
        el('span', { class: 'model-tag ' + (supports ? 'live' : 'manual') },
          supports ? t('runtimes.models.liveTag') : t('runtimes.models.manualTag')));
      if (!open) return chip;
      return [chip, this.renderAgentModelMenu(profile, host, chip, list)];
    },

    modelOptionsList(container, snapshot, currentValue, onPick, query) {
      if (!container) return [];
      container.innerHTML = '';
      const models = snapshot && Array.isArray(snapshot.models) ? snapshot.models : [];
      const q = String(query || '').trim().toLowerCase();
      const visible = q
        ? models.filter((model) => [model.id, model.label, model.provider || '']
          .join(' ').toLowerCase().includes(q))
        : models;
      for (const model of visible) {
        const selected = model.id === currentValue || model.label === currentValue;
        container.append(el('button', {
          class: 'model-option' + (selected ? ' selected' : ''),
          type: 'button',
          role: 'option',
          'aria-selected': String(selected),
          'data-id': model.id,
          title: modelDisplayTitle(model),
          onclick: (event) => {
            if (event && event.stopPropagation) event.stopPropagation();
            if (typeof onPick === 'function') onPick(model);
          },
        },
          el('span', { class: 'model-option-label' }, model.label),
          model.label !== model.id && !isProviderModel(model)
            ? el('span', { class: 'model-option-id' }, model.id) : null,
          model.provider ? el('span', { class: 'model-option-provider' }, model.provider) : null));
      }
      if (models.length > 0 && visible.length === 0) {
        container.append(el('div', { class: 'model-empty' }, t('runtimes.models.noMatch')));
      }
      return visible;
    },

    modelStatusText(snapshot, agent) {
      if (!snapshot) return '';
      const source = this.modelSourceName(agent);
      if (snapshot.status === 'loading') return t('runtimes.models.loading');
      if (snapshot.status === 'unsupported') return t('runtimes.models.unsupported');
      if (snapshot.status === 'error') {
        const reason = this.modelErrorReason(snapshot);
        if (snapshot.models && snapshot.models.length && snapshot.fromCache && snapshot.at != null) {
          const params = {
            source,
            minutes: this.modelCacheMinutes(snapshot.at),
          };
          return reason
            ? t('runtimes.models.errorCacheReason', { ...params, message: reason })
            : t('runtimes.models.errorCache', params);
        }
        return reason
          ? t('runtimes.models.errorReason', { message: reason })
          : t('runtimes.models.error');
      }
      if (snapshot.status === 'empty') return t('runtimes.models.empty');
      if (snapshot.status === 'ok') {
        if (snapshot.fromCache && snapshot.at != null) {
          return t('runtimes.models.fromCache', {
            source,
            minutes: this.modelCacheMinutes(snapshot.at),
          });
        }
        return t('runtimes.models.fromLive', { source });
      }
      return '';
    },

    // The failure text is shown verbatim (as plain text) next to the fallback
    // hint, clamped so a long backend/policy message cannot flood the menu.
    modelErrorReason(snapshot) {
      const raw = snapshot && snapshot.error != null ? String(snapshot.error) : '';
      if (!raw.trim()) return '';
      return summarize(raw, 180);
    },

    modelSourceName(agent) {
      const descriptor = this.descriptorFor(agent);
      return descriptor && descriptor.name ? descriptor.name : agentLabel(agent);
    },

    modelStatusClass(status) {
      if (status === 'error') return ' warn';
      if (status === 'loading') return ' busy';
      return '';
    },

    renderAgentModelMenu(profile, host, chip, list) {
      const snapshot = this.modelSnapshot(host, profile.agent);
      const supports = this.supportsModels(profile.agent);
      const stop = (event) => { if (event && event.stopPropagation) event.stopPropagation(); };
      const options = el('div', { class: 'model-options', role: 'listbox' });
      const currentProfile = () => this.profiles.find((item) => item.id === profile.id) || profile;
      // Resolve the snapshot on every draw: the menu opens while the model
      // request is still loading, and the filter input must see the list that
      // arrived afterwards instead of the initial empty snapshot.
      const draw = (query) => {
        const live = currentProfile();
        return this.modelOptionsList(options, this.modelSnapshot(host, live.agent), live.model,
          (model) => { this.saveProfileModel(live, modelPickValue(model)).catch(() => {}); }, query);
      };
      draw(this._modelMenuFilter);
      const filter = el('input', {
        class: 'model-filter',
        type: 'search',
        placeholder: t('runtimes.models.searchPlaceholder'),
        'aria-label': t('runtimes.models.filter'),
        oninput: (event) => {
          const value = event && event.target ? event.target.value : filter.value;
          this._modelMenuFilter = value == null ? '' : String(value);
          draw(this._modelMenuFilter);
        },
      });
      filter.value = this._modelMenuFilter || '';
      const foot = el('div', { class: 'model-menu-foot' });
      if (supports) {
        foot.append(el('button', {
          class: 'ghost tiny',
          type: 'button',
          onclick: (event) => {
            stop(event);
            this.refreshAgentModels(profile.id);
          },
        }, icon('refresh'), el('span', {}, t('runtimes.models.refresh'))));
      }
      foot.append(el('button', {
        class: 'link-btn tiny',
        type: 'button',
        onclick: (event) => {
          stop(event);
          this.closeModelMenus();
          this.renderAgentLists();
          this.openProfile(profile, { focusModel: true });
        },
      }, t('runtimes.models.manual')));
      const status = el('div', { class: 'model-status' + this.modelStatusClass(snapshot.status) },
        this.modelStatusText(snapshot, profile.agent));
      const menu = el('div', {
        class: 'model-menu agent-model-menu',
        role: 'dialog',
        onclick: (event) => stop(event),
        onkeydown: (event) => {
          if (event && event.key === 'Escape') {
            stop(event);
            this.closeModelMenus();
            this.renderAgentLists();
          }
        },
      },
        filter,
        options,
        status,
        foot);
      this._modelMenuHandle = {
        menu, options, status, draw, chip, list, profileId: profile.id, host, agent: profile.agent,
        _modelMenuPosition: null,
      };
      return menu;
    },

    renderAgentLists() {
      this.renderProfiles();
      this.renderRecent();
      this.renderNav();
    },

    // The inline dropdown is moved out of the scrollable table into a fixed
    // portal on document.body so the row list can never clip it. The test DOM
    // has no body container, so the menu simply stays inside the row there.
    discardAgentModelPortal(list) {
      const handle = this._modelMenuHandle;
      if (!handle || (list && handle.list !== list)) return;
      handle._modelMenuPosition = null;
      const portal = this._modelMenuPortal;
      this._modelMenuPortal = null;
      this._modelMenuHandle = null;
      if (portal && typeof portal.remove === 'function') portal.remove();
    },

    mountAgentModelMenu() {
      const handle = this._modelMenuHandle;
      if (!handle || !handle.menu || this._modelMenuPortal) return;
      const body = typeof document !== 'undefined' ? document.body : null;
      if (!body || typeof body.appendChild !== 'function') return;
      const menu = handle.menu;
      if (menu.classList) menu.classList.add('model-menu-portal');
      this._modelMenuPortal = menu;
      body.appendChild(menu);
      this.positionAgentModelMenu();
    },

    // Scroll and resize can fire in bursts; coalesce them to one layout read
    // per frame when the host supports rAF. Without rAF (the renderer test
    // sandbox), position synchronously so behaviour stays deterministic.
    scheduleAgentModelMenuPosition() {
      if (!this._modelMenuPortal) return;
      if (this._modelMenuPositionPending) return;
      const host = typeof window !== 'undefined' && window
        && typeof window.requestAnimationFrame === 'function' ? window : null;
      if (!host) {
        this.positionAgentModelMenu();
        return;
      }
      this._modelMenuPositionPending = true;
      host.requestAnimationFrame(() => {
        this._modelMenuPositionPending = false;
        this.positionAgentModelMenu();
      });
    },

    positionAgentModelMenu() {
      const handle = this._modelMenuHandle;
      const menu = this._modelMenuPortal;
      if (!menu || !handle || !handle.chip || !menu.style) return;
      if (typeof handle.chip.getBoundingClientRect !== 'function') return;
      const rect = handle.chip.getBoundingClientRect();
      if (!rect) return;
      const view = document.documentElement || {};
      // The scrollbar makes innerWidth/innerHeight larger than the client area
      // the fixed portal can actually occupy; clamp against the smaller one.
      const dim = (inner, client) => {
        if (inner > 0 && client > 0) return Math.min(inner, client);
        return inner > 0 ? inner : (client > 0 ? client : 0);
      };
      const win = typeof window !== 'undefined' && window ? window : {};
      const vw = dim(win.innerWidth || 0, view.clientWidth || 0);
      const vh = dim(win.innerHeight || 0, view.clientHeight || 0);
      if (!vw || !vh) return;
      const margin = 8;
      const gap = 4;
      const width = menu.offsetWidth || 270;
      const height = menu.offsetHeight || 300;
      const maxLeft = Math.max(margin, vw - width - margin);
      const maxTop = Math.max(margin, vh - height - margin);
      let left = Math.min(Math.max(rect.left, margin), maxLeft);
      let top = rect.bottom + gap;
      if (top + height > vh - margin) {
        const above = rect.top - height - gap;
        top = above >= margin ? above : maxTop;
      }
      // A chip scrolled out of the table keeps the menu readable inside the
      // viewport instead of parking it off-screen with the row.
      top = Math.min(Math.max(top, margin), maxTop);
      const nextLeft = Math.round(left) + 'px';
      const nextTop = Math.round(top) + 'px';
      const style = menu.style;
      const prev = handle._modelMenuPosition;
      const unchanged = !!prev && prev.menu === menu
        && prev.left === nextLeft && prev.top === nextTop
        && style.left === nextLeft && style.top === nextTop;
      if (unchanged) return;
      if (style.left !== nextLeft) style.left = nextLeft;
      if (style.top !== nextTop) style.top = nextTop;
      handle._modelMenuPosition = { menu, left: nextLeft, top: nextTop };
    },

    updateAgentModelMenu() {
      const handle = this._modelMenuHandle;
      if (!handle || this._modelMenuProfileId !== handle.profileId
        || this._modelMenuHostId !== handle.host) return false;
      const profile = this.profiles.find((item) => item.id === handle.profileId);
      if (!profile) {
        // The profile disappeared while its menu was open: drop the portal so
        // it cannot linger as an orphan attached to the body.
        this.closeModelMenus();
        return false;
      }
      const snapshot = this.modelSnapshot(handle.host, profile.agent);
      handle.draw(this._modelMenuFilter);
      if (handle.status) {
        handle.status.textContent = this.modelStatusText(snapshot, profile.agent);
        handle.status.className = 'model-status' + this.modelStatusClass(snapshot.status);
      }
      this.positionAgentModelMenu();
      return true;
    },

    eventInsideAny(target, nodes) {
      if (!target || typeof target !== 'object') return false;
      for (const node of nodes || []) {
        if (!node) continue;
        if (node === target) return true;
        if (typeof node.contains === 'function') {
          try {
            if (node.contains(target)) return true;
          } catch { /* target outside this document */ }
          continue;
        }
        let current = target;
        while (current) {
          if (current === node) return true;
          current = current.parent || current.parentNode || null;
        }
      }
      return false;
    },

    modelHint(agent, hostId) {
      if (agent === 'custom') return t('agents.customNoModel');
      if (!this.supportsModels(agent)) return t('runtimes.models.unsupported');
      return t('runtimes.models.hostHint', { host: this.hostName(hostId || this.currentHostId()) });
    },

    closeModelMenus() {
      // Closing or switching the dropdown keeps the host-level model state and
      // in-flight request alive: reopening reuses the same dedupe/cache instead
      // of dropping the reply and asking the bridge again.
      this._modelMenuProfileId = null;
      this._modelMenuHostId = null;
      this._modelMenuFilter = '';
      this.discardAgentModelPortal(null);
    },

    toggleAgentModelMenu(profileId) {
      const profile = this.profiles.find((item) => item.id === profileId) || null;
      if (!profile) return;
      const host = this.currentHostId();
      if (this._modelMenuProfileId === profileId && this._modelMenuHostId === host) {
        this.closeModelMenus();
        this.renderAgentLists();
        return;
      }
      this.closeModelMenus();
      this._modelMenuProfileId = profileId;
      this._modelMenuHostId = host;
      this._modelMenuFilter = '';
      this.renderAgentLists();
      this.fetchModels(host, profile.agent, { force: false }).catch(() => {});
    },

    refreshAgentModels(profileId) {
      const profile = this.profiles.find((item) => item.id === profileId);
      if (!profile) return Promise.resolve(null);
      const host = this._modelMenuHostId || this.currentHostId();
      return this.fetchModels(host, profile.agent, { force: true });
    },

    agentStatus(profile) {
      if (!profile) return 'saved';
      if (profile.agent === 'custom') return 'saved';
      const row = this.runtimeForAgent(profile.agent);
      if (!row) return 'saved';
      if (row.local && !this.localHostEnabled()) return 'localOff';
      if (row.health !== 'online') return 'saved';
      if (profile.agent === 'cursor-agent') return 'needLogin';
      if (profile.agent === 'gemini') return 'detectOnly';
      return 'online';
    },

    agentStatusTone(status) {
      if (status === 'online') return 'ok';
      if (status === 'needLogin' || status === 'detectOnly') return 'warn';
      if (status === 'localOff') return 'off';
      return 'muted';
    },

    runtimeForAgent(agent) {
      return this.rows().find((row) => (row.source === 'builtin' || row.source === 'detected')
        && row.kind === agent) || null;
    },

    renderAgentRow(profile, list) {
      const host = this.currentHostId();
      const status = this.agentStatus(profile);
      const runtime = this.runtimeForAgent(profile.agent);
      const latest = this.profileLatest(profile);
      const stop = (event) => { if (event && event.stopPropagation) event.stopPropagation(); };
      const state = el('span', {
        class: 'agent-state ' + this.agentStatusTone(status),
        title: t('agents.status.' + status),
      }, el('span', { class: 'dot' }), t('agents.status.' + status));
      return el('div', {
        class: 'agent-row profile-card' + (this._modelMenuProfileId === profile.id ? ' menu-open' : ''),
        'data-id': profile.id,
        role: 'row',
        onclick: () => this.openProfile(profile),
      },
        el('div', { class: 'agent-cell agent-main', role: 'cell' },
          el('div', { class: 'agent-name-line' },
            el('span', { class: 'profile-name', title: profile.name }, profile.name),
            el('span', { class: 'profile-rev' }, t('profiles.revision', { revision: profile.revision })),
            el('span', { class: 'profile-agent' }, agentLabel(profile.agent))),
          el('div', { class: 'profile-desc', title: profile.description || profile.id },
            profile.description ? summarize(profile.description, 96) : profile.id)),
        el('div', { class: 'agent-cell', role: 'cell' }, state),
        el('div', { class: 'agent-cell agent-runtime', role: 'cell' },
          el('span', { class: 'agent-runtime-name', title: runtime ? runtime.name : agentLabel(profile.agent) },
            runtime ? runtime.name : agentLabel(profile.agent)),
          el('span', { class: 'agent-runtime-host' }, this.hostName(host))),
        el('div', { class: 'agent-cell agent-model-cell', role: 'cell' }, this.renderAgentModelCell(profile, host, list)),
        el('div', { class: 'agent-cell agent-recent', role: 'cell', title: latest ? this.relative(latest) : '' },
          latest ? this.relative(latest) : '—'),
        el('div', { class: 'agent-cell agent-actions', role: 'cell' },
          el('div', { class: 'profile-actions' },
            el('button', {
              class: 'link-btn',
              type: 'button',
              onclick: (event) => { stop(event); this.useProfile(profile); },
            }, t('profiles.action.use')),
            el('button', {
              class: 'icon-btn tiny',
              type: 'button',
              title: t('profiles.action.edit'),
              'aria-label': t('profiles.action.edit'),
              onclick: (event) => { stop(event); this.openProfile(profile); },
            }, icon('edit')),
            el('button', {
              class: 'icon-btn tiny danger',
              type: 'button',
              title: t('profiles.action.delete'),
              'aria-label': t('profiles.action.delete'),
              onclick: (event) => { stop(event); this.removeProfile(profile).catch(() => {}); },
            }, icon('trash')))));
    },

    // Profile task activity, by `profileId` or `profileName`.
    profileLatest(profile) {
      if (!profile) return 0;
      let latest = 0;
      for (const task of this.tasks()) {
        if (!task || typeof task !== 'object') continue;
        if (task.profileId !== profile.id && task.profileName !== profile.name) continue;
        latest = Math.max(latest, this.taskStamp(task));
      }
      return latest;
    },

    recentProfiles() {
      return this.profiles
        .map((profile) => ({ profile, stamp: this.profileLatest(profile) }))
        .filter((item) => item.stamp > 0)
        .sort((a, b) => b.stamp - a.stamp || String(a.profile.name).localeCompare(String(b.profile.name)));
    },

    profilePayload(profile, overrides = {}) {
      if (!profile) return { error: t('profiles.err.unavailable') };
      const agent = AGENTS.includes(overrides.agent) ? overrides.agent : profile.agent;
      const custom = agent === 'custom';
      const rawModel = overrides.model != null ? String(overrides.model).trim() : String(profile.model || '').trim();
      const model = custom ? '' : rawModel;
      if (model && (model.startsWith('-') || utf8Length(model) > PROFILE_MODEL_MAX_BYTES)) {
        return { error: t('profiles.err.model') };
      }
      const payload = {
        name: profile.name,
        description: profile.description || null,
        agent,
        model: custom ? null : (model || null),
        sandbox: SANDBOXES.includes(profile.sandbox) ? profile.sandbox : 'workspace-write',
        shell: custom && SHELLS.includes(profile.shell) ? profile.shell : 'posix',
        cwd: profile.cwd || null,
        timeoutSec: Number.isInteger(profile.timeoutSec) ? profile.timeoutSec : null,
        customCommand: custom ? profile.customCommand : null,
        instructions: profile.instructions || '',
      };
      if (profile.id) payload.id = profile.id;
      return { profile: payload };
    },

    // Selecting a model from a row's dropdown saves the profile through the
    // same store call as the editor. On failure the list is re-rendered from
    // the unchanged store, so the chip falls back to the previous model.
    async saveProfileModel(profile, modelId) {
      if (!profile || !profile.id) return false;
      if (profile.agent === 'custom') return false;
      const checked = this.profilePayload(profile, { model: modelId });
      if (checked.error) {
        App.toast(checked.error, { type: 'error' });
        return false;
      }
      const api = profilesApi();
      if (!api || typeof api.save !== 'function') {
        App.toast(t('profiles.saveError', { message: t('profiles.err.unavailable') }), { type: 'error' });
        return false;
      }
      try {
        await api.save(checked.profile);
        this.closeModelMenus();
        await this.reloadProfiles();
        this.render();
        App.toast(t('profiles.saved', { name: checked.profile.name }), { type: 'success' });
        return true;
      } catch (error) {
        App.toast(t('profiles.saveError', { message: errorText(error) }), { type: 'error' });
        this.renderAgentLists();
        return false;
      }
    },

    // A profile is dispatched to a saved remote host: the page's current host
    // wins unless it is the local machine, then the first saved connection.
    // With no saved connection the local machine is the only remaining target,
    // and only while Settings allows it. A profile cwd that only makes sense
    // remotely is left for the backend to reject; it is never rewritten here.
    profileHost() {
      const connections = this.connections().filter((connection) => connection && connection.id);
      const current = this.currentHostId();
      if (current && current !== LOCAL_ID && connections.some((connection) => connection.id === current)) {
        return current;
      }
      if (connections.length) return connections[0].id;
      return this.localHostEnabled() ? LOCAL_ID : null;
    },

    useProfile(profile) {
      if (!profile || !profile.id) return false;
      const hostId = this.profileHost();
      if (!hostId) {
        App.toast(t('runtimes.err.host'), { type: 'info', title: t('profiles.action.use') });
        return false;
      }
      return this.openDispatch({
        hostId,
        kind: profile.agent,
        name: profile.name,
        command: '',
        cwd: profile.cwd || null,
        timeoutSec: Number.isInteger(profile.timeoutSec) ? profile.timeoutSec : null,
        local: this.isLocal(hostId),
      }, profile);
    },

    // ---------- profile editor ----------
    openProfile(record, options = {}) {
      const profile = record && record.id ? normalizeProfile(record) : null;
      this._editingProfile = profile ? profile.id : null;
      const set = (id, value) => {
        const node = $('#' + id);
        if (node) node.value = value;
      };
      set('profile-name', profile ? profile.name : '');
      set('profile-description', profile ? profile.description : '');
      const profileAgent = profile && AGENTS.includes(profile.agent) ? profile.agent : 'codex';
      set('profile-agent', profileAgent);
      set('profile-model', profile
        ? this.modelValueForDisplay(this.currentHostId(), profileAgent, profile.model)
        : '');
      set('profile-cwd', profile ? profile.cwd : '');
      set('profile-timeout', String(profile && Number.isInteger(profile.timeoutSec) ? profile.timeoutSec : 300));
      set('profile-sandbox', profile ? profile.sandbox : 'workspace-write');
      set('profile-shell', profile ? profile.shell : 'posix');
      set('profile-custom-command', profile ? profile.customCommand : '');
      set('profile-instructions', profile ? profile.instructions : '');
      const title = $('#profile-title');
      if (title) title.textContent = t(profile ? 'profiles.edit.title' : 'profiles.add.title');
      this.profileError('');
      // Opening the editor is a new model-list context: drop any older
      // in-flight request and start from the current host + runtime.
      if (this._profileModelKey) this.invalidateModelKey(this._profileModelKey);
      this._profileModelKey = null;
      this._profileModelMenuOpen = false;
      const profileFilter = $('#profile-model-filter');
      if (profileFilter) profileFilter.value = '';
      this.renderProfileAgentFields();
      this.updateProfileInstructionsCount();
      this._profileOpen = true;
      this.syncScrim();
      const dialog = $('#profile-dialog');
      if (dialog) dialog.hidden = false;
      this.refreshProfileModels({ force: false });
      // Manual model entry from a row dropdown lands on the model field with
      // its current value selected; opening the editor from a row still starts
      // at the name field.
      if (options && options.focusModel) {
        const modelInput = $('#profile-model');
        if (modelInput && typeof modelInput.focus === 'function') {
          modelInput.focus();
          if (typeof modelInput.select === 'function') modelInput.select();
        }
      } else {
        const name = $('#profile-name');
        if (name && typeof name.focus === 'function') name.focus();
      }
      return true;
    },

    closeProfile() {
      if (!this._profileOpen) return;
      this._profileOpen = false;
      this._editingProfile = null;
      if (this._profileModelKey) this.invalidateModelKey(this._profileModelKey);
      this._profileModelKey = null;
      this._profileModelMenuOpen = false;
      const menu = $('#profile-model-menu');
      if (menu) menu.hidden = true;
      const dialog = $('#profile-dialog');
      if (dialog) dialog.hidden = true;
      this.syncScrim();
    },

    renderProfileAgentFields() {
      const select = $('#profile-agent');
      const agent = select ? select.value : 'codex';
      const custom = agent === 'custom';
      const shellField = $('#profile-shell-field');
      if (shellField) shellField.hidden = !custom;
      const customField = $('#profile-custom-field');
      if (customField) customField.hidden = !custom;
      const modelInput = $('#profile-model');
      const toggle = $('#profile-model-toggle');
      const combo = $('#profile-model-combo');
      const menu = $('#profile-model-menu');
      if (modelInput) {
        modelInput.disabled = custom;
        if (custom) modelInput.value = '';
      }
      if (toggle) toggle.disabled = custom;
      if (combo) combo.className = 'model-combo' + (custom ? ' is-disabled' : '');
      if (custom) {
        this._profileModelMenuOpen = false;
        if (menu) menu.hidden = true;
      }
      this.renderProfileModelUI();
    },

    refreshProfileModels(options = {}) {
      const force = !!(options && options.force === true);
      const input = $('#profile-model');
      if (!input) return Promise.resolve(null);
      const agentSelect = $('#profile-agent');
      const agent = agentSelect ? agentSelect.value : 'codex';
      const host = this.currentHostId();
      const key = this.modelKey(host, agent);
      if (agent === 'custom') {
        if (this._profileModelKey && this._profileModelKey !== key) this.invalidateModelKey(this._profileModelKey);
        this._profileModelKey = null;
        this.renderProfileModelUI();
        return Promise.resolve(this.modelSnapshot(host, agent));
      }
      if (this._profileModelKey && this._profileModelKey !== key) {
        this.invalidateModelKey(this._profileModelKey);
      }
      this._profileModelKey = key;
      this.renderProfileModelUI();
      return this.fetchModels(host, agent, { force });
    },

    renderProfileModelUI() {
      const agentSelect = $('#profile-agent');
      const agent = agentSelect ? agentSelect.value : 'codex';
      const custom = agent === 'custom';
      const input = $('#profile-model');
      // A legacy Pi `provider/model` value opened before the snapshot arrived
      // collapses once the late model reply gets rendered. Only an exact
      // snapshot match normalizes; custom and unmatched values stay as typed.
      if (!custom && input) {
        const raw = String(input.value == null ? '' : input.value).trim();
        const normalized = this.modelValueForDisplay(this.currentHostId(), agent, raw);
        if (normalized !== raw) input.value = normalized;
      }
      const hint = $('#profile-model-hint');
      if (hint) hint.textContent = this.modelHint(agent, this.currentHostId());
      const combo = $('#profile-model-combo');
      if (combo) combo.className = 'model-combo' + (custom ? ' is-disabled' : '');
      const toggle = $('#profile-model-toggle');
      const menu = $('#profile-model-menu');
      const open = this._profileModelMenuOpen && !custom;
      if (toggle) {
        toggle.disabled = custom;
        toggle.setAttribute('aria-expanded', String(open));
      }
      if (menu) menu.hidden = !open;
      if (!open) return;
      const host = this.currentHostId();
      const snapshot = this.modelSnapshot(host, agent);
      const current = input ? String(input.value == null ? '' : input.value).trim() : '';
      const filter = $('#profile-model-filter');
      const options = $('#profile-model-options');
      this.modelOptionsList(options, snapshot, current, (model) => {
        if (input) input.value = modelPickValue(model);
        this._profileModelMenuOpen = false;
        this.renderProfileModelUI();
        if (input && typeof input.focus === 'function') input.focus();
      }, filter ? filter.value : '');
      const status = $('#profile-model-status');
      if (status) {
        status.textContent = this.modelStatusText(snapshot, agent);
        status.className = 'model-status' + this.modelStatusClass(snapshot.status);
      }
      const refresh = $('#profile-model-refresh');
      if (refresh) refresh.disabled = !this.supportsModels(agent);
    },

    updateProfileInstructionsCount() {
      const counter = $('#profile-instructions-count');
      if (!counter) return;
      const field = $('#profile-instructions');
      const bytes = utf8Length(field ? field.value : '');
      counter.textContent = t('profiles.instructionsBytes', {
        bytes,
        max: PROFILE_INSTRUCTIONS_MAX_BYTES,
      });
      counter.classList.toggle('warn', bytes > PROFILE_INSTRUCTIONS_MAX_BYTES);
      if (field) {
        field.setAttribute('aria-invalid', bytes > PROFILE_INSTRUCTIONS_MAX_BYTES ? 'true' : 'false');
      }
    },

    profileError(message) {
      const slot = $('#profile-error');
      if (!slot) return;
      slot.textContent = message || '';
      slot.hidden = !message;
    },

    // The same limits the backend applies in `agent/profiles.rs`, checked here
    // so a rejected save names the field instead of arriving as a raw message.
    validateProfile() {
      const value = (id) => String(($('#' + id) || {}).value == null ? '' : $('#' + id).value).trim();
      const name = value('profile-name');
      const nameChars = [...name].length;
      // The name is also the `<profile instructions: …>` header, so a break,
      // NUL or angle bracket in it could forge that boundary; the backend
      // refuses the same text.
      if (/[\r\n\0<>]/.test(name) || nameChars < 1 || nameChars > PROFILE_NAME_MAX_CHARS) {
        return { error: t('profiles.err.name') };
      }
      const description = value('profile-description');
      if ([...description].length > PROFILE_DESCRIPTION_MAX_CHARS) {
        return { error: t('profiles.err.description') };
      }
      const agent = value('profile-agent');
      if (!AGENTS.includes(agent)) return { error: t('profiles.err.agent') };
      const custom = agent === 'custom';
      // A custom command never uses a model: the field is disabled and cleared,
      // and the payload always sends null whatever was typed before switching.
      // A legacy Pi `provider/model` value still normalizes on save even if a
      // late snapshot reply has not repainted the input yet.
      const model = custom ? ''
        : this.modelValueForDisplay(this.currentHostId(), agent, value('profile-model'));
      if (model) {
        if (model.startsWith('-') || utf8Length(model) > PROFILE_MODEL_MAX_BYTES) {
          return { error: t('profiles.err.model') };
        }
      }
      const cwd = value('profile-cwd');
      if (cwd) {
        if (/[\r\n\0]/.test(cwd) || utf8Length(cwd) > PROFILE_CWD_MAX_BYTES) {
          return { error: t('profiles.err.cwd') };
        }
      }
      const rawTimeout = value('profile-timeout');
      let timeoutSec = null;
      if (rawTimeout !== '') {
        if (!/^\d+$/.test(rawTimeout)) return { error: t('profiles.err.timeout') };
        timeoutSec = Number(rawTimeout);
        if (!Number.isSafeInteger(timeoutSec) || timeoutSec > PROFILE_TIMEOUT_MAX_SEC) {
          return { error: t('profiles.err.timeout') };
        }
      }
      const sandbox = value('profile-sandbox') || 'workspace-write';
      if (!SANDBOXES.includes(sandbox)) return { error: t('profiles.err.sandbox') };
      // A non-custom profile always runs POSIX: the built-in command templates
      // use POSIX redirection, so the backend refuses anything else.
      const shell = custom ? (value('profile-shell') || 'posix') : 'posix';
      if (!SHELLS.includes(shell)) return { error: t('profiles.err.shell') };
      const customCommand = custom ? value('profile-custom-command') : '';
      if (custom && !customCommand) return { error: t('profiles.err.customCommand') };
      const instructions = String(($('#profile-instructions') || {}).value == null
        ? '' : $('#profile-instructions').value).trim();
      const instructionBytes = utf8Length(instructions);
      if (instructionBytes > PROFILE_INSTRUCTIONS_MAX_BYTES) {
        return {
          error: t('profiles.err.instructions', {
            bytes: instructionBytes,
            max: PROFILE_INSTRUCTIONS_MAX_BYTES,
          }),
        };
      }
      // camelCase fields only: the backend ignores `revision`, so the page never
      // sends it back and cannot pin or roll the counter.
      const profile = {
        name,
        description: description || null,
        agent,
        model: custom ? null : (model || null),
        sandbox,
        shell,
        cwd: cwd || null,
        timeoutSec,
        customCommand: custom ? customCommand : null,
        instructions,
      };
      if (this._editingProfile) profile.id = this._editingProfile;
      return { profile };
    },

    async saveProfile() {
      const checked = this.validateProfile();
      if (checked.error) {
        this.profileError(checked.error);
        return false;
      }
      const api = profilesApi();
      if (!api || typeof api.save !== 'function') {
        this.profileError(t('profiles.err.unavailable'));
        return false;
      }
      const save = $('#profile-save');
      if (save) save.disabled = true;
      try {
        await api.save(checked.profile);
        await this.reloadProfiles();
        this.closeProfile();
        this.render();
        App.toast(t('profiles.saved', { name: checked.profile.name }), { type: 'success' });
        return true;
      } catch (error) {
        this.profileError(t('profiles.saveError', { message: errorText(error) }));
        return false;
      } finally {
        if (save) save.disabled = false;
      }
    },

    async removeProfile(profile) {
      if (!profile || !profile.id) return false;
      const ok = await App.confirm({
        title: t('profiles.action.delete'),
        message: t('profiles.deleteConfirm', { name: profile.name }) + '\n' + t('profiles.deleteBody'),
        danger: true,
        okLabel: t('tasks.confirmOk'),
      });
      if (!ok) return false;
      const api = profilesApi();
      if (!api || typeof api.remove !== 'function') {
        App.toast(t('profiles.deleteError', { message: t('profiles.err.unavailable') }), { type: 'error' });
        return false;
      }
      try {
        await api.remove(profile.id);
        await this.reloadProfiles();
        this.render();
        App.toast(t('profiles.deleted', { name: profile.name }), { type: 'success' });
        return true;
      } catch (error) {
        App.toast(t('profiles.deleteError', { message: errorText(error) }), { type: 'error' });
        return false;
      }
    },

    healthLabel(health) {
      return t('runtimes.health.' + health);
    },

    filterRuntimeRows(rows, query) {
      const q = String(query || '').trim().toLowerCase();
      const source = Array.isArray(rows) ? rows : [];
      if (!q) return source.slice();
      return source.filter((row) => {
        if (!row) return false;
        const haystack = [
          row.name,
          row.kind,
          row.command,
          row.entry ? row.entry.path : '',
          row.entry ? row.entry.version : '',
          row.entry ? row.entry.source : '',
          t('runtimes.source.' + row.source),
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(q);
      });
    },

    modelBrief(host, agent) {
      const snapshot = this.modelSnapshot(host, agent);
      return [
        snapshot.status,
        snapshot.models.length,
        snapshot.at,
        snapshot.fromCache,
        snapshot.models.map((model) => model.id).join(','),
      ];
    },

    renderTable() {
      const body = $('#rt-rows');
      if (!body) return;
      const hostId = this.currentHostId();
      const all = this.rows();
      const rows = this.filterRuntimeRows(all, this._runtimeSearch);
      const openKey = this._runtimeModelsOpenHost === hostId ? this._runtimeModelsOpen : null;
      const empty = $('#rt-empty');
      const emptyText = $('#rt-empty-text');
      if (empty) empty.hidden = rows.length > 0;
      if (emptyText) {
        if (this._probing === hostId) emptyText.textContent = t('agents.probe.loading');
        else if (this._runtimeSearch && all.length > 0) emptyText.textContent = t('runtimes.emptySearch');
        else emptyText.textContent = t('agents.probe.installedEmpty');
      }
      const key = JSON.stringify({
        host: hostId,
        query: this._runtimeSearch,
        probing: this._probing === hostId,
        // The entry's own fields are part of the key: a probe that only moves a
        // CLI to another path, source or version must still repaint the row.
        rows: rows.map((row) => [
          row.key,
          row.name,
          row.health,
          row.source,
          row.dispatchable,
          row.models === true,
          row.entry ? row.entry.path : '',
          row.entry ? row.entry.version : '',
          row.entry ? row.entry.source : '',
          this.modelBrief(hostId, row.kind),
        ]),
        selected: this._selectedKey,
        openModels: openKey,
        openBrief: openKey && rows.some((row) => row.key === openKey)
          ? this.modelBrief(hostId, (rows.find((row) => row.key === openKey) || {}).kind)
          : null,
      });
      if (key === this._tableKey) return;
      this._tableKey = key;
      body.innerHTML = '';
      for (const row of rows) {
        body.append(this.renderRow(row));
        if (openKey === row.key) body.append(this.renderRuntimeModelRow(row));
      }
    },

    modelChipLabel(snapshot, supports) {
      if (!supports) return t('runtimes.models.manualInput');
      if (snapshot && snapshot.models && snapshot.models.length > 0) {
        return t('runtimes.models.count', { count: snapshot.models.length });
      }
      if (snapshot && snapshot.status === 'loading') return t('runtimes.models.loadingShort');
      return t('runtimes.models.manualInput');
    },

    renderRow(row) {
      const hostId = this.currentHostId();
      const stats = this.taskStats(row);
      const version = row.entry && row.entry.version ? summarize(row.entry.version, 60) : '';
      const supports = row.models === true || this.supportsModels(row.kind);
      const snapshot = this.modelSnapshot(hostId, row.kind);
      const open = this._runtimeModelsOpen === row.key && this._runtimeModelsOpenHost === hostId;
      const stop = (event) => { if (event && event.stopPropagation) event.stopPropagation(); };
      const actions = [];
      if (row.dispatchable) {
        actions.push(el('button', {
          class: 'link-btn',
          type: 'button',
          onclick: (event) => {
            stop(event);
            this.openDispatch(row);
          },
        }, t('runtimes.action.dispatch')));
      } else if (row.local) {
        // Local execution is off in Settings: keep the reason on the row
        // instead of offering a dispatch the form would only refuse.
        actions.push(el('span', {
          class: 'rt-readonly',
          title: t('runtimes.local.offHint'),
        }, t('runtimes.action.localOff')));
      } else {
        actions.push(el('span', { class: 'rt-readonly' }, t('runtimes.action.view')));
      }
      if (row.editable) {
        actions.push(el('button', {
          class: 'icon-btn tiny',
          type: 'button',
          title: t('runtimes.action.edit'),
          'aria-label': t('runtimes.action.edit'),
          onclick: (event) => {
            stop(event);
            this.openAdd(row.record);
          },
        }, icon('edit')));
        actions.push(el('button', {
          class: 'icon-btn tiny danger',
          type: 'button',
          title: t('runtimes.action.delete'),
          'aria-label': t('runtimes.action.delete'),
          onclick: (event) => {
            stop(event);
            this.removeCustom(row.record).catch(() => {});
          },
        }, icon('trash')));
      }
      const healthNote = row.health === 'online' && row.kind === 'cursor-agent'
        ? t('runtimes.health.needLogin')
        : row.health === 'online' && row.kind === 'gemini'
          ? t('runtimes.health.detectOnly')
          : '';

      return el('tr', {
        class: row.key === this._selectedKey ? 'selected' : '',
        'data-key': row.key,
        onclick: () => this.selectRow(row.key),
      },
        el('td', {},
          el('div', { class: 'rt-name' },
            el('span', { class: 'rt-logo ' + (row.kind || 'custom'), 'aria-hidden': 'true' },
              row.kind === 'codex' ? icon('terminal') : row.kind === 'pi' ? icon('activity') : '⌘'),
            el('div', { class: 'rt-name-text' },
              el('div', { class: 'rt-name-n' }, row.name),
              el('div', { class: 'rt-name-c', title: row.entry ? row.entry.path : row.command }, row.command)))),
        el('td', {},
          el('div', { class: 'rt-health-wrap' },
            el('span', {
              class: 'rt-health' + (row.health === 'missing' ? ' warn' : row.health === 'online' ? '' : ' off'),
            }, el('span', { class: 'dot' }), this.healthLabel(row.health)),
            healthNote ? el('span', { class: 'rt-health-note' }, healthNote) : null)),
        el('td', {}, el('span', { class: 'rt-cell-mono', title: version }, version || t('runtimes.unknownVersion'))),
        el('td', {},
          el('button', {
            class: 'rt-mchip' + (open ? ' open' : '') + (supports && snapshot.models.length ? ' live' : ' manual'),
            type: 'button',
            title: t('runtimes.models.title'),
            'aria-expanded': String(open),
            'data-key': row.key,
            onclick: (event) => {
              stop(event);
              this.toggleRuntimeModels(row);
            },
          }, this.modelChipLabel(snapshot, supports))),
        el('td', {}, el('span', { class: 'rt-src ' + row.source }, t('runtimes.source.' + row.source))),
        el('td', {}, el('span', { class: 'rt-cell-mono' }, stats.recent || t('runtimes.noTasks'))),
        el('td', {}, el('div', { class: 'rt-actions' }, ...actions)));
    },

    toggleRuntimeModels(row) {
      if (!row) return;
      const hostId = this.currentHostId();
      if (this._runtimeModelsOpen === row.key && this._runtimeModelsOpenHost === hostId) {
        this._runtimeModelsOpen = null;
        this._runtimeModelsOpenHost = null;
        this._tableKey = '';
        this.renderTable();
        return;
      }
      this._runtimeModelsOpen = row.key;
      this._runtimeModelsOpenHost = hostId;
      this._tableKey = '';
      this.renderTable();
      this.fetchModels(hostId, row.kind, { force: false }).catch(() => {});
    },

    refreshRuntimeModels(row) {
      if (!row) return Promise.resolve(null);
      return this.fetchModels(this.currentHostId(), row.kind, { force: true });
    },

    renderRuntimeModelRow(row) {
      return el('tr', { class: 'rt-model-row', 'data-key': 'models:' + row.key },
        el('td', { colspan: '7' }, this.renderRuntimeModelPanel(row)));
    },

    renderRuntimeModelPanel(row) {
      const hostId = this.currentHostId();
      const snapshot = this.modelSnapshot(hostId, row.kind);
      const supports = row.models === true || this.supportsModels(row.kind);
      const stop = (event) => { if (event && event.stopPropagation) event.stopPropagation(); };
      const models = Array.isArray(snapshot.models) ? snapshot.models : [];
      const chips = models.length
        ? el('div', { class: 'rt-model-chips' },
          ...models.map((model) => el('span', {
            class: 'model-chip',
            title: modelDisplayTitle(model),
          },
            el('span', { class: 'model-chip-name' }, model.label),
            model.provider ? el('span', { class: 'model-chip-provider' }, model.provider) : null)))
        : null;
      return el('div', { class: 'rt-model-panel' },
        el('div', { class: 'rt-model-panel-head' },
          el('span', { class: 'rt-model-title' }, t('runtimes.models.title')),
          el('span', { class: 'rt-model-command', title: row.command }, row.command),
          el('span', { class: 'spacer' }),
          supports
            ? el('button', {
              class: 'ghost tiny',
              type: 'button',
              onclick: (event) => {
                stop(event);
                this.refreshRuntimeModels(row);
              },
            }, icon('refresh'), el('span', {}, t('runtimes.models.reload')))
            : null),
        el('div', { class: 'rt-model-meta' + this.modelStatusClass(snapshot.status) },
          this.modelStatusText(snapshot, row.kind)),
        chips,
        el('p', { class: 'rt-model-note' }, t('runtimes.models.sourceNote')));
    },

    selectRow(key) {
      this._selectedKey = key === this._selectedKey ? null : key;
      this._tableKey = '';
      this.renderTable();
      this.renderProps();
    },

    renderProps() {
      const panel = $('#rt-props');
      const title = $('#rt-props-title');
      const body = $('#rt-props-body');
      const actions = $('#rt-props-actions');
      const close = $('#rt-props-close');
      if (!panel || !body) return;
      if (this._view !== 'runtimes') {
        panel.hidden = true;
        if (actions) { actions.hidden = true; actions.innerHTML = ''; }
        return;
      }
      const prop = (label, value) => el('div', { class: 'rt-prop' },
        el('span', { class: 'k' }, label),
        el('span', { class: 'v' }, value));
      const row = this._selectedKey ? this.rowByKey(this._selectedKey) : null;
      if (!row) {
        // No row selected: the panel becomes the probe-policy card, so the
        // right rail keeps explaining what probing and model lists cost.
        panel.hidden = false;
        if (title) title.textContent = t('runtimes.policy.title');
        if (close) close.hidden = true;
        if (actions) { actions.hidden = true; actions.innerHTML = ''; }
        body.innerHTML = '';
        body.append(
          prop(t('runtimes.policy.timeoutLabel'), t('runtimes.policy.timeoutValue')),
          prop(t('runtimes.policy.outputLabel'), t('runtimes.policy.outputValue')),
          prop(t('runtimes.policy.cacheLabel'), t('runtimes.policy.cacheValue')),
          prop(t('runtimes.policy.probeLabel'), t('runtimes.policy.probeValue')),
          el('p', { class: 'rt-prop-note' }, t('runtimes.policy.qoder')),
          el('p', { class: 'rt-prop-note' }, t('runtimes.policy.models')));
        return;
      }
      panel.hidden = false;
      if (close) close.hidden = false;
      if (title) title.textContent = row.name;
      body.innerHTML = '';
      body.append(
        prop(t('runtimes.props.state'), this.healthLabel(row.health)),
        prop(t('runtimes.props.source'), t('runtimes.source.' + row.source)),
        prop(t('runtimes.props.host'), this.hostName(this.currentHostId())),
        prop(t('runtimes.props.command'), row.entry ? row.entry.path : row.command));
      if (row.entry && row.entry.version) body.append(prop(t('runtimes.props.version'), row.entry.version));
      // Which detection pass found the CLI (plain PATH, login shell, or the
      // local pass). A row without a probe entry has no source to report.
      const detectedBy = row.entry && row.entry.source ? row.entry.source : 'unknown';
      body.append(prop(t('runtimes.props.detectedBy'), t('runtimes.detectedBy.' + detectedBy)));
      // What this build can do with the CLI, straight from the descriptor.
      if (row.capabilities && row.capabilities.length) {
        body.append(prop(t('runtimes.props.capabilities'), row.capabilities.join(' · ')));
      }
      const stats = this.taskStats(row);
      body.append(
        prop(t('runtimes.props.recent'), stats.recent || t('runtimes.noTasks')),
        prop(t('runtimes.props.week'), stats.week || t('runtimes.noTasks')));
      const cache = this.cacheFor(this.currentHostId());
      body.append(prop(t('runtimes.props.probed'), cache ? fmtTime(cache.at) : t('runtimes.neverProbed')));
      body.append(
        el('div', { class: 'rt-prop-section' }, t('runtimes.props.policy')),
        el('p', { class: 'rt-prop-note' }, t('runtimes.props.policyText')));
      if (row.local && !this.localHostEnabled()) {
        body.append(el('p', { class: 'rt-prop-note' }, t('runtimes.local.offHint')));
      }
      if (actions) {
        actions.innerHTML = '';
        actions.hidden = false;
        if (row.dispatchable) {
          actions.append(el('button', {
            class: 'primary small',
            type: 'button',
            onclick: () => this.openDispatch(row),
          }, icon('activity'), el('span', {}, t('runtimes.action.dispatch'))));
        }
        if (row.editable) {
          actions.append(el('button', {
            class: 'ghost small',
            type: 'button',
            onclick: () => this.openAdd(row.record),
          }, icon('edit'), el('span', {}, t('runtimes.action.edit'))));
        }
      }
    },

    // ---------- custom runtime dialog ----------
    openAdd(record) {
      const hostId = this.currentHostId();
      if (!hostId || this.isLocal(hostId)) {
        this.showError(t('runtimes.err.host'));
        return false;
      }
      this._editing = record && record.id ? record.id : null;
      const set = (id, value) => {
        const node = $('#' + id);
        if (node) node.value = value;
      };
      set('rt-name', record ? record.name : '');
      set('rt-kind', record && KINDS.includes(record.kind) ? record.kind : 'custom');
      set('rt-command', record ? record.command : '');
      set('rt-args', record ? (record.args || []).join(' ') : '');
      set('rt-cwd', record && record.cwd ? record.cwd : '');
      set('rt-timeout', String(record && Number.isInteger(record.timeoutSec) ? record.timeoutSec : 300));
      const title = $('#rt-add-title');
      if (title) title.textContent = t(record ? 'runtimes.add.editTitle' : 'runtimes.add.title');
      const error = $('#rt-add-error');
      if (error) { error.textContent = ''; error.hidden = true; }
      this._addOpen = true;
      this.syncScrim();
      const dialog = $('#rt-add-dialog');
      if (dialog) dialog.hidden = false;
      const name = $('#rt-name');
      if (name && typeof name.focus === 'function') name.focus();
      return true;
    },

    closeAdd() {
      if (!this._addOpen) return;
      this._addOpen = false;
      this._editing = null;
      const dialog = $('#rt-add-dialog');
      if (dialog) dialog.hidden = true;
      this.syncScrim();
    },

    showError(message) {
      this._error = message || '';
      this.renderError();
    },

    addError(message) {
      const slot = $('#rt-add-error');
      if (!slot) return;
      slot.textContent = message || '';
      slot.hidden = !message;
    },

    validateRuntime() {
      const value = (id) => String(($('#' + id) || {}).value == null ? '' : $('#' + id).value).trim();
      const name = value('rt-name');
      // Count code points like the backend, not UTF-16 units: a 32-character
      // CJK name is 32 characters, not 64.
      const nameLength = [...name].length;
      if (nameLength < 1 || nameLength > 64) return { error: t('runtimes.err.name') };
      const kind = value('rt-kind');
      if (!KINDS.includes(kind)) return { error: t('runtimes.err.kind') };
      const command = value('rt-command');
      if (!command || /\s/.test(command) || SHELL_META.test(command)) {
        return { error: t('runtimes.err.command') };
      }
      const rawArgs = value('rt-args');
      const args = rawArgs ? rawArgs.split(/\s+/) : [];
      if (args.some((arg) => SHELL_META.test(arg))) return { error: t('runtimes.err.args') };
      const cwd = value('rt-cwd');
      if (cwd && SHELL_META.test(cwd)) return { error: t('runtimes.err.cwd') };
      const rawTimeout = value('rt-timeout');
      let timeoutSec = null;
      if (rawTimeout !== '') {
        if (!/^\d+$/.test(rawTimeout) || !Number.isSafeInteger(Number(rawTimeout))) {
          return { error: t('runtimes.err.timeout') };
        }
        timeoutSec = Number(rawTimeout);
      }
      return {
        runtime: {
          ...(this._editing ? { id: this._editing } : {}),
          hostId: this.currentHostId(),
          name,
          kind,
          command,
          args,
          cwd: cwd || null,
          timeoutSec,
        },
      };
    },

    async saveAdd() {
      const checked = this.validateRuntime();
      if (checked.error) {
        this.addError(checked.error);
        return false;
      }
      const api = runtimesApi();
      if (!api || typeof api.save !== 'function') {
        this.addError(t('runtimes.saveError', { message: t('agents.err.unavailable') }));
        return false;
      }
      const save = $('#rt-add-save');
      if (save) save.disabled = true;
      try {
        await api.save(checked.runtime);
        await this.loadCustom();
        this.closeAdd();
        this._tableKey = '';
        this.render();
        App.toast(t('runtimes.saved', { name: checked.runtime.name }), { type: 'success' });
        return true;
      } catch (error) {
        this.addError(t('runtimes.saveError', { message: errorText(error) }));
        return false;
      } finally {
        if (save) save.disabled = false;
      }
    },

    async removeCustom(record) {
      if (!record || !record.id) return false;
      const ok = await App.confirm({
        title: t('runtimes.action.delete'),
        message: t('runtimes.deleteConfirm', { name: record.name }) + '\n' + t('runtimes.deleteBody'),
        danger: true,
        okLabel: t('tasks.confirmOk'),
      });
      if (!ok) return false;
      const api = runtimesApi();
      if (!api || typeof api.remove !== 'function') {
        App.toast(t('runtimes.deleteError', { message: t('agents.err.unavailable') }), { type: 'error' });
        return false;
      }
      try {
        await api.remove(record.id);
        await this.loadCustom();
        if (this._selectedKey === 'custom:' + record.id) this._selectedKey = null;
        this._tableKey = '';
        this.render();
        App.toast(t('runtimes.deleted', { name: record.name }), { type: 'success' });
        return true;
      } catch (error) {
        App.toast(t('runtimes.deleteError', { message: errorText(error) }), { type: 'error' });
        return false;
      }
    },

    // ---------- dispatch dialog (old compose form) ----------
    // Saved SSH connections first, then the local machine when Settings allows
    // it. The option is rebuilt with the list, so it can never appear twice.
    fillHosts() {
      const select = $('#agents-host');
      if (!select) return null;
      const connections = this.connections().filter((connection) => connection && connection.id);
      const local = this.localHostEnabled();
      const previous = select.value || null;
      select.innerHTML = '';
      for (const connection of connections) {
        select.append(el('option', { value: connection.id }, optionLabel(connection)));
      }
      if (local) select.append(el('option', { value: LOCAL_ID }, t('local.hostName')));
      const ids = connections.map((connection) => connection.id);
      const usable = (id) => !!id && (ids.includes(id) || (local && id === LOCAL_ID));
      // Prefer what the form already had, then the active session, then the
      // first saved connection, and finally the local machine.
      const wanted = [previous, App.state && App.state.activeId].find(usable);
      select.value = wanted || ids[0] || (local ? LOCAL_ID : '');
      const anyHost = ids.length > 0 || local;
      const noHost = $('#agents-no-host');
      if (noHost) noHost.hidden = anyHost;
      select.disabled = !anyHost;
      this.syncStartState();
      return select.value || null;
    },

    renderAgentFields() {
      const agentSelect = $('#agents-agent');
      const agent = agentSelect ? agentSelect.value : 'codex';
      const sandboxField = $('#agents-sandbox-field');
      if (sandboxField) sandboxField.hidden = agent !== 'codex';
      const custom = agent === 'custom';
      const shellField = $('#agents-shell-field');
      if (shellField) shellField.hidden = !custom;
      const customField = $('#agents-custom-field');
      if (customField) customField.hidden = !custom;
      const modelInput = $('#agents-model');
      const toggle = $('#agents-model-toggle');
      const combo = $('#agents-model-combo');
      const menu = $('#agents-model-menu');
      if (modelInput) {
        modelInput.disabled = custom;
        if (custom) modelInput.value = '';
      }
      if (toggle) toggle.disabled = custom;
      if (combo) combo.className = 'model-combo' + (custom ? ' is-disabled' : '');
      if (custom) {
        this._dispatchModelMenuOpen = false;
        if (menu) menu.hidden = true;
      }
      this.renderDispatchModelUI();
    },

    dispatchModelHost() {
      const select = $('#agents-host');
      if (select && select.value) return select.value;
      if (this.localHostEnabled()) return LOCAL_ID;
      return this.currentHostId() || LOCAL_ID;
    },

    refreshDispatchModels(options = {}) {
      const force = !!(options && options.force === true);
      const input = $('#agents-model');
      if (!input) return Promise.resolve(null);
      const agentSelect = $('#agents-agent');
      const agent = agentSelect ? agentSelect.value : 'codex';
      const host = this.dispatchModelHost();
      const key = this.modelKey(host, agent);
      if (agent === 'custom') {
        if (this._dispatchModelKey && this._dispatchModelKey !== key) this.invalidateModelKey(this._dispatchModelKey);
        this._dispatchModelKey = null;
        this.renderDispatchModelUI();
        return Promise.resolve(this.modelSnapshot(host, agent));
      }
      if (this._dispatchModelKey && this._dispatchModelKey !== key) {
        this.invalidateModelKey(this._dispatchModelKey);
      }
      this._dispatchModelKey = key;
      this.renderDispatchModelUI();
      return this.fetchModels(host, agent, { force });
    },

    renderDispatchModelUI() {
      const agentSelect = $('#agents-agent');
      const agent = agentSelect ? agentSelect.value : 'codex';
      const custom = agent === 'custom';
      const host = this.dispatchModelHost();
      const input = $('#agents-model');
      // Same late-snapshot rewrite as the profile editor: a legacy Pi
      // `provider/model` value collapses only on an exact snapshot match,
      // even while the dropdown menu stays closed.
      if (!custom && input) {
        const raw = String(input.value == null ? '' : input.value).trim();
        const normalized = this.modelValueForDisplay(host, agent, raw);
        if (normalized !== raw) input.value = normalized;
      }
      const hint = $('#agents-model-hint');
      if (hint) hint.textContent = this.modelHint(agent, host);
      const combo = $('#agents-model-combo');
      if (combo) combo.className = 'model-combo' + (custom ? ' is-disabled' : '');
      const toggle = $('#agents-model-toggle');
      const menu = $('#agents-model-menu');
      const open = this._dispatchModelMenuOpen && !custom;
      if (toggle) {
        toggle.disabled = custom;
        toggle.setAttribute('aria-expanded', String(open));
      }
      if (menu) menu.hidden = !open;
      if (!open) return;
      const snapshot = this.modelSnapshot(host, agent);
      const current = input ? String(input.value == null ? '' : input.value).trim() : '';
      const filter = $('#agents-model-filter');
      const options = $('#agents-model-options');
      this.modelOptionsList(options, snapshot, current, (model) => {
        if (input) input.value = modelPickValue(model);
        this._dispatchModelMenuOpen = false;
        this.renderDispatchModelUI();
        if (input && typeof input.focus === 'function') input.focus();
      }, filter ? filter.value : '');
      const status = $('#agents-model-status');
      if (status) {
        status.textContent = this.modelStatusText(snapshot, agent);
        status.className = 'model-status' + this.modelStatusClass(snapshot.status);
      }
      const refresh = $('#agents-model-refresh');
      if (refresh) refresh.disabled = !this.supportsModels(agent);
    },

    updatePromptCount() {
      const prompt = $('#agents-prompt');
      const counter = $('#agents-prompt-count');
      if (!counter) return;
      const bytes = utf8Length(prompt ? prompt.value : '');
      counter.textContent = t('agents.bytes', { bytes, max: PROMPT_MAX_BYTES });
      counter.classList.toggle('warn', bytes > PROMPT_MAX_BYTES);
      if (prompt) prompt.setAttribute('aria-invalid', bytes > PROMPT_MAX_BYTES ? 'true' : 'false');
    },

    hasHosts() {
      return this.localHostEnabled()
        || this.connections().some((connection) => connection && connection.id);
    },

    syncStartState() {
      const button = $('#agents-start');
      if (!button) return;
      button.disabled = this._starting || !this.hasHosts() || this._followBlocked;
      button.setAttribute('aria-busy', this._starting ? 'true' : 'false');
    },

    setBusy(busy) {
      this._starting = !!busy;
      const label = $('#agents-start-label');
      if (label) label.textContent = busy ? t('agents.starting') : t('runtimes.dispatch.start');
      const form = $('#agents-form');
      if (form) form.setAttribute('aria-busy', busy ? 'true' : 'false');
      this.syncStartState();
    },

    formError(message) {
      const slot = $('#agents-form-error');
      if (!slot) return;
      slot.textContent = message || '';
      slot.hidden = !message;
    },

    // ---------- dispatch: follow the terminal directory ----------
    // The terminal module only exposes a read-only cwd view. Nothing here
    // touches App.files.followTerminal: the file page keeps its own switch.
    loadFollowPreference() {
      const store = storage();
      if (!store) return true;
      try { return store.getItem(DISPATCH_FOLLOW_KEY) !== '0'; } catch { return true; }
    },

    saveFollowPreference(on) {
      const store = storage();
      if (!store) return;
      try { store.setItem(DISPATCH_FOLLOW_KEY, on ? '1' : '0'); } catch { /* storage disabled */ }
    },

    terminalApi() {
      const terminal = App.terminal;
      return terminal && typeof terminal.cwdStateFor === 'function' ? terminal : null;
    },

    dispatchHost() {
      const select = $('#agents-host');
      return select && select.value ? select.value : '';
    },

    followReasonKey(reason) {
      switch (reason) {
        case 'noTerminal': return 'runtimes.dispatch.follow.noTerminal';
        case 'notReady': return 'runtimes.dispatch.follow.notReady';
        case 'unsupported': return 'runtimes.dispatch.follow.unsupported';
        case 'failed': return 'runtimes.dispatch.follow.failed';
        case 'waiting': return 'runtimes.dispatch.follow.waiting';
        default: return 'runtimes.dispatch.follow.unavailable';
      }
    },

    // Windows SFTP homes come back as `/C:/Users/...`; the remote command side
    // addresses the drive as `C:/...` (the dispatch spec's path rule).
    normalizeTerminalCwd(cwd) {
      const text = String(cwd == null ? '' : cwd).trim();
      return /^\/[A-Za-z]:\//.test(text) ? text.slice(1) : text;
    },

    setDispatchCwd(value) {
      const input = $('#agents-cwd');
      if (input) input.value = value == null ? '' : String(value);
    },

    // Recompute the switch, the hint and the submit guard from the terminal's
    // read-only state. A host with no usable terminal disables the switch (the
    // user types the directory) but never silently pretends to follow.
    renderFollowState() {
      const box = $('#chk-dispatch-follow');
      const slot = $('#dispatch-follow-state');
      const input = $('#agents-cwd');
      if (!box || !slot) return;
      const terminal = this.terminalApi();
      const host = this.dispatchHost();
      if (!host) {
        box.checked = false;
        box.disabled = true;
        this._dispatchFollow = false;
        this._followBlocked = false;
        slot.textContent = t('agents.noHost');
        slot.classList.remove('warn');
        slot.title = slot.textContent;
        if (input) input.readOnly = false;
        this.syncStartState();
        return;
      }
      if (this.isLocal(host)) {
        // A local run never opens an SSH session, so there is no terminal to
        // follow: the switch stays off and a blank directory is the backend's
        // ~/.srs/sessions. A blocked follow must never disable dispatch here.
        box.checked = false;
        box.disabled = true;
        this._dispatchFollow = false;
        this._followBlocked = false;
        slot.textContent = t('runtimes.dispatch.follow.local');
        slot.classList.remove('warn');
        slot.title = slot.textContent;
        if (input) input.readOnly = false;
        this.syncStartState();
        return;
      }
      if (!terminal) {
        box.checked = false;
        box.disabled = true;
        this._dispatchFollow = false;
        this._followBlocked = false;
        slot.textContent = t('runtimes.dispatch.follow.noTerminal');
        slot.classList.add('warn');
        slot.title = slot.textContent;
        if (input) input.readOnly = false;
        this.syncStartState();
        return;
      }
      const state = terminal.cwdStateFor(host);
      const usable = state.ok || state.reason === 'waiting' || state.reason === 'notReady';
      if (!usable) this._dispatchFollow = false;
      else this._dispatchFollow = this._followPref;
      box.disabled = !usable;
      box.checked = this._dispatchFollow;
      this._followBlocked = this._dispatchFollow && !state.ok;
      if (input) input.readOnly = this._dispatchFollow;
      if (this._dispatchFollow && state.ok) this.setDispatchCwd(this.normalizeTerminalCwd(state.cwd));
      let text;
      let warn = false;
      if (state.ok) {
        if (this._dispatchFollow) text = t('runtimes.dispatch.follow.ready', { cwd: state.cwd });
        else text = t('runtimes.dispatch.follow.manual');
      } else {
        text = t(this.followReasonKey(state.reason));
        warn = true;
      }
      slot.textContent = text;
      slot.classList.toggle('warn', warn);
      slot.title = text;
      this.syncStartState();
    },

    async requestFollowCwd(host) {
      const terminal = this.terminalApi();
      if (!terminal || typeof terminal.requestCwd !== 'function' || !host) return null;
      const state = await terminal.requestCwd(host);
      if (this._dispatchOpen && host === this.dispatchHost()) this.renderFollowState();
      return state;
    },

    bindDispatchCwd() {
      this.unbindDispatchCwd();
      // The host select also changes while the dialog is closed; only the open
      // dialog may subscribe to terminal events.
      if (!this._dispatchOpen) return;
      const host = this.dispatchHost();
      // Switching hosts must not carry the previous terminal's directory into
      // the manual field: fall back to the runtime's own default, if any.
      if (this._cwdHost && this._cwdHost !== host) {
        this.setDispatchCwd(this._dispatch && this._dispatch.cwd ? this._dispatch.cwd : '');
      }
      this._cwdHost = host || null;
      this.renderFollowState();
      const terminal = this.terminalApi();
      if (!terminal || typeof terminal.onCwdChange !== 'function') {
        if (this._dispatchFollow) this.requestFollowCwd(host).catch(() => {});
        return;
      }
      this._cwdOff = terminal.onCwdChange((event) => {
        if (!this._dispatchOpen || !event || event.hostId !== this.dispatchHost()) return;
        this.renderFollowState();
        // A pane that just became ready still has to be asked once for OSC 7.
        if (this._dispatchFollow && terminal.cwdStateFor(host).reason === 'waiting') {
          this.requestFollowCwd(host).catch(() => {});
        }
      });
      if (this._dispatchFollow) this.requestFollowCwd(host).catch(() => {});
    },

    unbindDispatchCwd() {
      if (!this._cwdOff) return;
      try { this._cwdOff(); } catch { /* the terminal went away */ }
      this._cwdOff = null;
    },

    toggleDispatchFollow(on) {
      this._followPref = !!on;
      this.saveFollowPreference(this._followPref);
      this.renderFollowState();
      if (this._dispatchFollow) this.requestFollowCwd(this.dispatchHost()).catch(() => {});
    },

    // The submit-time guard: a followed directory must be current and usable,
    // and an OSC 7 that has not arrived yet blocks the task instead of running
    // it in an unexpected directory.
    async resolveDispatchCwd() {
      if (!this._dispatchFollow) return true;
      const host = this.dispatchHost();
      let state = null;
      try {
        state = await this.requestFollowCwd(host);
      } catch (error) {
        this.formError(t('runtimes.dispatch.follow.blocked', { reason: errorText(error) }));
        return false;
      }
      if (!state || !state.ok) {
        this.renderFollowState();
        const reason = t(this.followReasonKey(state ? state.reason : 'waiting'));
        this.formError(t('runtimes.dispatch.follow.blocked', { reason }));
        return false;
      }
      this.setDispatchCwd(this.normalizeTerminalCwd(state.cwd));
      this.renderFollowState();
      return true;
    },

    // ---------- dispatch: Agent Profile ----------
    // The select lists None plus every stored profile. Opening a dispatch
    // without a profile still fills it, so switching profiles mid-dialog works.
    fillProfileSelect(selectedId) {
      const select = $('#agents-profile');
      if (!select) return;
      select.innerHTML = '';
      select.append(el('option', { value: '' }, t('profiles.none')));
      for (const profile of this.profiles) {
        select.append(el('option', { value: profile.id },
          profile.name + ' · ' + agentLabel(profile.agent)));
      }
      const ids = this.profiles.map((profile) => profile.id);
      select.value = selectedId && ids.includes(selectedId) ? selectedId : '';
    },

    // A profile fills the fields the request would otherwise leave at the
    // runtime's defaults. The form still sends them explicitly (the backend's
    // "explicit field wins" rule), and the Prompt is never touched.
    applyProfileToForm(profile) {
      if (!profile) return;
      const set = (id, value) => {
        const node = $('#' + id);
        if (node) node.value = value;
      };
      const agent = AGENTS.includes(profile.agent) ? profile.agent : 'custom';
      set('agents-agent', agent);
      set('agents-model', this.modelValueForDisplay(
        this.dispatchModelHost(), agent, profile.model || ''));
      set('agents-cwd', profile.cwd || '');
      // A profile without a timeout keeps the dialog's own default (300), the
      // same value the form pre-fills without a profile.
      set('agents-timeout', String(Number.isInteger(profile.timeoutSec) ? profile.timeoutSec : 300));
      set('agents-sandbox', SANDBOXES.includes(profile.sandbox) ? profile.sandbox : 'workspace-write');
      set('agents-shell', SHELLS.includes(profile.shell) ? profile.shell : 'posix');
      set('agents-custom-command', profile.customCommand || '');
      this._dispatchModelMenuOpen = false;
      this.renderAgentFields();
      // Choosing a profile changes the runtime (and possibly its model list):
      // refresh against the dialog's current host. While openDispatch is still
      // filling the form it calls the refresh itself once the dialog is shown.
      if (this._dispatchOpen) this.refreshDispatchModels({ force: false });
    },

    applyProfileHint(profile) {
      const slot = $('#agents-profile-hint');
      if (!slot) return;
      if (!profile) {
        slot.textContent = '';
        slot.title = '';
        return;
      }
      const bytes = utf8Length(profile.instructions);
      const parts = [];
      if (profile.description) parts.push(summarize(profile.description, 80));
      if (bytes > 0) parts.push(t('profiles.hint.instructions', { bytes }));
      else parts.push(t('profiles.hint.noInstructions'));
      const text = parts.join(' · ');
      slot.textContent = text;
      slot.title = text;
    },

    // Choosing a profile applies its defaults; choosing None only forgets the
    // selection, because the fields already hold explicit values the user may
    // have written and the backend would send them anyway.
    selectDispatchProfile(id) {
      const selected = id ? this.profiles.find((profile) => profile.id === id) || null : null;
      this._dispatchProfile = selected;
      if (selected) this.applyProfileToForm(selected);
      this.applyProfileHint(selected);
      this.renderDispatchRuntimeLine();
      // The new leader cannot delegate to itself: prune before repainting.
      this.renderDelegates();
      return selected;
    },

    // ---------- dispatch: local serial delegation (Squad-lite) ----------
    // Only the local host delegates; the field is hidden for remote hosts and
    // the selection is pruned whenever it stops being valid (leader switched
    // to a selected member, profile removed, host left local).
    dispatchDelegates() {
      return Array.isArray(this._dispatchDelegates) ? this._dispatchDelegates : [];
    },

    selectedProfileId() {
      return this._dispatchProfile ? this._dispatchProfile.id : null;
    },

    // Every saved profile except the leader itself is a candidate member.
    delegateCandidates() {
      const leaderId = this.selectedProfileId();
      return this.profiles.filter((profile) => profile && profile.id && profile.id !== leaderId);
    },

    pruneDelegates() {
      const local = this.isLocal(this.dispatchHost());
      const allowed = local ? this.delegateCandidates().map((profile) => profile.id) : [];
      this._dispatchDelegates = this.dispatchDelegates()
        .filter((id) => allowed.includes(id));
    },

    resetDelegates() {
      this._dispatchDelegates = [];
      const field = $('#agents-delegates-field');
      if (field) field.hidden = true;
      const list = $('#agents-delegates-list');
      if (list) list.innerHTML = '';
      const empty = $('#agents-delegates-empty');
      if (empty) empty.hidden = true;
    },

    toggleDelegate(id, on) {
      if (!id) return;
      const current = this.dispatchDelegates();
      if (!on || id === this.selectedProfileId()) {
        this._dispatchDelegates = current.filter((entry) => entry !== id);
      } else if (!current.includes(id)) {
        this._dispatchDelegates = [...current, id];
      }
    },

    renderDelegates() {
      const field = $('#agents-delegates-field');
      const list = $('#agents-delegates-list');
      const empty = $('#agents-delegates-empty');
      if (!field || !list) return;
      const local = this.isLocal(this.dispatchHost());
      field.hidden = !local;
      if (!local) {
        this._dispatchDelegates = [];
        list.innerHTML = '';
        if (empty) empty.hidden = true;
        return;
      }
      this.pruneDelegates();
      const selected = this.dispatchDelegates();
      const candidates = this.delegateCandidates();
      list.innerHTML = '';
      for (const profile of candidates) {
        const box = el('input', { type: 'checkbox', value: profile.id });
        box.checked = selected.includes(profile.id);
        box.addEventListener('change', () => this.toggleDelegate(profile.id, box.checked));
        list.append(el('label', { class: 'check-row' },
          box,
          el('span', { class: 'delegate-name', title: profile.name },
            profile.name + ' · ' + agentLabel(profile.agent))));
      }
      if (empty) empty.hidden = candidates.length > 0;
    },

    dispatchRuntimeLabel(profile) {
      return t('profiles.dispatchLine', {
        name: profile.name,
        agent: agentLabel(profile.agent),
      });
    },

    renderDispatchRuntimeLine() {
      const runtime = $('#dispatch-runtime');
      if (!runtime) return;
      const profile = this._dispatchProfile;
      if (profile) {
        runtime.hidden = false;
        runtime.textContent = this.dispatchRuntimeLabel(profile);
        return;
      }
      const row = this._dispatch;
      if (!row) {
        runtime.hidden = true;
        runtime.textContent = '';
        return;
      }
      // With no profile the form is what runs, not the row that opened it: the
      // user may have cleared a profile whose agent differs from this row, and
      // the line must not claim the row's runtime in that case. The row's
      // command is only appended while the form still names the row's agent.
      const agent = $('#agents-agent') ? $('#agents-agent').value : '';
      const effective = AGENTS.includes(agent) ? agent : row.kind;
      const label = effective === row.kind ? row.name : agentLabel(effective);
      runtime.hidden = false;
      runtime.textContent = t('runtimes.runtime') + ': ' + label
        + (effective === row.kind && row.command ? ' · ' + row.command : '');
    },

    openDispatch(row, profile) {
      if (!row) return false;
      // A local row (or a profile that fell back to this machine) needs the
      // Settings opt-in. Without it the form would offer a host the backend
      // refuses to run on, so say where to turn it on instead.
      const local = row.local === true || this.isLocal(row.hostId);
      if (local && !this.localHostEnabled()) {
        App.toast(t('runtimes.local.offHint'), { type: 'info', title: t('runtimes.dispatch.title') });
        return false;
      }
      this._dispatch = row;
      this._followPref = this.loadFollowPreference();
      this._dispatchFollow = false;
      this._followBlocked = false;
      this._dispatchDelegates = [];
      // A new dialog starts a new model-list context for its host + runtime.
      if (this._dispatchModelKey) this.invalidateModelKey(this._dispatchModelKey);
      this._dispatchModelKey = null;
      this._dispatchModelMenuOpen = false;
      const dispatchFilter = $('#agents-model-filter');
      if (dispatchFilter) dispatchFilter.value = '';
      const set = (id, value) => {
        const node = $('#' + id);
        if (node) node.value = value;
      };
      this.fillHosts();
      const hostSelect = $('#agents-host');
      const targetHost = local ? LOCAL_ID : row.hostId;
      if (hostSelect && targetHost) {
        const values = Array.from(hostSelect.children || [], (option) => option && option.value).filter(Boolean);
        if (values.includes(targetHost)) hostSelect.value = targetHost;
      }
        set('agents-agent', row.kind && AGENTS.includes(row.kind) ? row.kind : 'custom');
      this.renderAgentFields();
      set('agents-prompt', '');
      set('agents-cwd', row.cwd || '');
      set('agents-model', '');
      set('agents-timeout', String(Number.isInteger(row.timeoutSec) ? row.timeoutSec : 300));
      set('agents-sandbox', 'workspace-write');
      set('agents-shell', 'posix');
      // A custom runtime dispatches through the custom adapter, which expects
      // the prompt file placeholder in its command line. The placeholder is
      // shell-quoted as one word: a remote home with a space would otherwise be
      // split by the remote shell. The POSIX default is what this form exposes.
        set('agents-custom-command', row.kind === 'custom'
          ? [row.command, ...(row.args || []), '"${SRS_AGENT_PROMPT_FILE}"'].filter(Boolean).join(' ')
          : '');
      // The profile (when the row came from one) overrides the row defaults;
      // the Prompt stays empty for the user.
      this._dispatchProfile = profile && profile.id ? profile : null;
      this.fillProfileSelect(this._dispatchProfile ? this._dispatchProfile.id : null);
      if (this._dispatchProfile) this.applyProfileToForm(this._dispatchProfile);
      this.applyProfileHint(this._dispatchProfile);
      this.renderDelegates();
      this.renderDispatchRuntimeLine();
      this.formError('');
      const status = $('#agents-form-status');
      if (status) status.textContent = '';
      this.updatePromptCount();
      this._dispatchOpen = true;
      this.syncScrim();
      const dialog = $('#dispatch-dialog');
      if (dialog) dialog.hidden = false;
      this.refreshDispatchModels({ force: false });
      this.bindDispatchCwd();
      const prompt = $('#agents-prompt');
      if (prompt && typeof prompt.focus === 'function') prompt.focus();
      return true;
    },

    closeDispatch() {
      if (!this._dispatchOpen) return;
      this._dispatchOpen = false;
      this._dispatch = null;
      this._dispatchProfile = null;
      if (this._dispatchModelKey) this.invalidateModelKey(this._dispatchModelKey);
      this._dispatchModelKey = null;
      this._dispatchModelMenuOpen = false;
      const menu = $('#agents-model-menu');
      if (menu) menu.hidden = true;
      this.resetDelegates();
      this.unbindDispatchCwd();
      this._dispatchFollow = false;
      this._followBlocked = false;
      this._cwdHost = null;
      const dialog = $('#dispatch-dialog');
      if (dialog) dialog.hidden = true;
      this.applyProfileHint(null);
      this.syncScrim();
    },

    syncScrim() {
      const scrim = $('#rt-scrim');
      if (scrim) scrim.hidden = !(this._addOpen || this._dispatchOpen || this._profileOpen);
    },

    // The prompt the backend actually runs for this request: the profile
    // instructions, then the user's prompt. Same header the backend composes
    // (`agent/profiles.rs::compose_prompt`), so the size check below measures
    // exactly what the adapter will receive.
    composedPrompt(prompt) {
      const profile = this._dispatchProfile;
      const instructions = profile ? String(profile.instructions || '').trim() : '';
      if (!profile || !instructions) return String(prompt);
      return `<profile instructions: ${profile.name}>\n${instructions}\n</profile instructions>\n\n${prompt}`;
    },

    validate() {
      this.updatePromptCount();
      const host = $('#agents-host') ? $('#agents-host').value : '';
      if (!host) return { error: t('agents.err.host') };
      const prompt = $('#agents-prompt') ? $('#agents-prompt').value : '';
      if (!String(prompt).trim()) return { error: t('agents.err.prompt') };
      const profile = this._dispatchProfile;
      const combined = this.composedPrompt(prompt);
      // With a profile the caps apply to what the CLI reads, not just to the
      // textarea: the instructions-plus-prompt total is what the adapter
      // refuses, and saying "prompt" would blame the wrong half.
      const bytes = utf8Length(combined);
      if (bytes > PROMPT_MAX_BYTES) {
        return {
          error: profile
            ? t('profiles.err.combined', { bytes, max: PROMPT_MAX_BYTES })
            : t('agents.err.promptBytes', { bytes, max: PROMPT_MAX_BYTES }),
        };
      }
      // The bridge counts UTF-8 bytes of the JSON-escaped prompt (quotes,
      // backslashes and control characters included); `.length` would count
      // UTF-16 code units and let non-ASCII prompts pass here only to fail
      // after the request reaches the bridge.
      const escaped = utf8Length(JSON.stringify(combined).slice(1, -1));
      if (escaped > PROMPT_MAX_ESCAPED_BYTES) {
        return {
          error: profile
            ? t('profiles.err.combinedEscaped', { bytes: escaped, max: PROMPT_MAX_ESCAPED_BYTES })
            : t('agents.err.promptEscaped', { bytes: escaped, max: PROMPT_MAX_ESCAPED_BYTES }),
        };
      }
      const agent = $('#agents-agent') ? $('#agents-agent').value : '';
      if (!AGENTS.includes(agent)) return { error: t('agents.err.agent') };

      const rawTimeout = String($('#agents-timeout') ? $('#agents-timeout').value : '').trim();
      let timeoutSec = null;
      if (rawTimeout !== '') {
        if (!/^\d+$/.test(rawTimeout)) return { error: t('agents.err.timeout') };
        const parsed = Number(rawTimeout);
        if (!Number.isSafeInteger(parsed)) return { error: t('agents.err.timeout') };
        timeoutSec = parsed;
      }

      const customCommand = String($('#agents-custom-command') ? $('#agents-custom-command').value : '').trim();
      const custom = agent === 'custom';
      if (custom && !customCommand) return { error: t('agents.err.custom') };
      // A custom command does not take a model. For the rest, the same limit
      // the backend applies to a profile model is checked before the request.
      // Normalize against this host/agent's snapshot so a legacy Pi
      // `provider/model` value is never sent with its provider prefix.
      const model = custom ? '' : this.modelValueForDisplay(host, agent,
        String($('#agents-model') ? $('#agents-model').value : ''));
      if (model && (model.startsWith('-') || utf8Length(model) > PROFILE_MODEL_MAX_BYTES)) {
        return { error: t('agents.err.model') };
      }

      const request = { host, agent, prompt };
      const cwd = String($('#agents-cwd') ? $('#agents-cwd').value : '').trim();
      if (cwd) request.cwd = cwd;
      if (model) request.model = model;
      if (agent === 'codex') {
        request.sandbox = ($('#agents-sandbox') && $('#agents-sandbox').value) || 'workspace-write';
      }
      if (custom) {
        request.shell = ($('#agents-shell') && $('#agents-shell').value) || 'posix';
        request.customCommand = customCommand;
      }
      if (timeoutSec !== null) request.timeoutSec = timeoutSec;
      // The profile still travels with the request: it is how a task record
      // names the id, name and revision it ran with, and how the backend knows
      // the instructions were already merged rather than typed by the user.
      if (this._dispatchProfile) request.profileId = this._dispatchProfile.id;
      // Delegation is local-only and serial: only a non-empty selection on the
      // local host adds the key, so a remote or plain dispatch never carries it.
      if (this.isLocal(host)) {
        const selected = this.dispatchDelegates();
        const delegates = this.delegateCandidates()
          .filter((profile) => selected.includes(profile.id))
          .map((profile) => profile.id);
        if (delegates.length > 0) request.delegates = delegates;
      }
      return { request };
    },

    async start() {
      if (this._starting) return null;
      const status = $('#agents-form-status');
      if (status) status.textContent = '';
      this.formError('');
      // Refresh the followed directory right before the request is built: the
      // terminal may have moved since the dialog opened. A waiting or
      // unsupported cwd stops here instead of dispatching in a guess.
      if (!(await this.resolveDispatchCwd())) return null;
      const checked = this.validate();
      if (checked.error) {
        this.formError(checked.error);
        return null;
      }
      const api = agentsApi();
      if (!api || typeof api.start !== 'function') {
        this.formError(t('agents.err.unavailable'));
        return null;
      }
      this.setBusy(true);
      try {
        const record = await api.start(checked.request);
        const id = record && typeof record.id === 'string' ? record.id : null;
        this.closeDispatch();
        App.toast(t('agents.created', { id: id || '—' }), { type: 'success' });
        // The task center owns task history: refresh it, then open the new
        // task's drawer (a task parked for approval simply shows when it
        // starts; the notification entry covers the pending request).
        if (App.tasks) {
          try {
            await App.tasks.refresh();
            if (id) await App.tasks.openTask(id);
          } catch { /* the task center keeps its own list */ }
        }
        return record;
      } catch (error) {
        this.formError(t('agents.errorPrefix', { message: errorText(error) }));
        return null;
      } finally {
        this.setBusy(false);
      }
    },

    // ---------- init ----------
    init() {
      const refresh = $('#rt-refresh');
      if (refresh) refresh.addEventListener('click', () => { this.probe(this.currentHostId(), { force: true }).catch(() => {}); });
      const add = $('#rt-add');
      if (add) add.addEventListener('click', () => this.openAdd(null));
      // Management subview navigation (local state; not persisted).
      for (const [id, view] of [
        ['rt-nav-agents', 'agents'],
        ['rt-nav-recent', 'recent'],
        ['rt-nav-runtimes', 'runtimes'],
        ['rt-nav-tasks', 'tasks'],
      ]) {
        const node = $('#' + id);
        if (node) node.addEventListener('click', () => this.showView(view));
      }
      const profileAdd = $('#rt-profile-add');
      if (profileAdd) profileAdd.addEventListener('click', () => this.openProfile(null));
      const emptyAdd = $('#rt-profiles-empty-add');
      if (emptyAdd) emptyAdd.addEventListener('click', () => this.openProfile(null));
      const agentSearch = $('#rt-agent-search');
      if (agentSearch) {
        agentSearch.addEventListener('input', () => {
          this._agentSearch = agentSearch.value || '';
          this.renderProfiles();
          this.renderNav();
        });
      }
      const recentSearch = $('#rt-recent-search');
      if (recentSearch) {
        recentSearch.addEventListener('input', () => {
          this._recentSearch = recentSearch.value || '';
          this.renderRecent();
          this.renderNav();
        });
      }
      const runtimeSearch = $('#rt-runtime-search');
      if (runtimeSearch) {
        runtimeSearch.addEventListener('input', () => {
          this._runtimeSearch = runtimeSearch.value || '';
          this._tableKey = '';
          this.renderTable();
        });
      }
      // The inline model menu is a fixed portal; keep it anchored when any
      // scroll container (the agent table itself scrolls, not just the page)
      // or the window changes. Scroll events do not bubble, so listen in the
      // capture phase to see scrolling from every nested container.
      if (!this._viewportListenersBound) {
        this._viewportListenersBound = true;
        if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
          document.addEventListener('scroll', (event) => {
            const portal = this._modelMenuPortal;
            // Scrolling inside the dropdown itself does not move its anchor.
            if (!portal) return;
            if (event && event.target && this.eventInsideAny(event.target, [portal])) return;
            this.scheduleAgentModelMenuPosition();
          }, true);
          document.addEventListener('keydown', (event) => {
            if (!event || event.key !== 'Escape') return;
            if (this._profileModelMenuOpen) {
              this._profileModelMenuOpen = false;
              this.renderProfileModelUI();
              return;
            }
            if (this._dispatchModelMenuOpen) {
              this._dispatchModelMenuOpen = false;
              this.renderDispatchModelUI();
              return;
            }
            if (this._modelMenuProfileId) {
              this.closeModelMenus();
              this.renderAgentLists();
              return;
            }
            if (this._profileOpen) { this.closeProfile(); return; }
            if (this._addOpen) { this.closeAdd(); return; }
            if (this._dispatchOpen) this.closeDispatch();
          });
          document.addEventListener('click', (event) => {
            const target = event && event.target;
            if (!target) return;
            if (this._profileModelMenuOpen
              && !this.eventInsideAny(target, [$('#profile-model-combo'), $('#profile-model-toggle'), $('#profile-model-menu')])) {
              this._profileModelMenuOpen = false;
              this.renderProfileModelUI();
            }
            if (this._dispatchModelMenuOpen
              && !this.eventInsideAny(target, [$('#agents-model-combo'), $('#agents-model-toggle'), $('#agents-model-menu')])) {
              this._dispatchModelMenuOpen = false;
              this.renderDispatchModelUI();
            }
            if (this._modelMenuProfileId) {
              const handle = this._modelMenuHandle;
              const inside = handle && this.eventInsideAny(target, [handle.menu, handle.chip]);
              if (!inside) {
                this.closeModelMenus();
                this.renderAgentLists();
              }
            }
          });
        }
        if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', () => this.scheduleAgentModelMenuPosition());
        }
      }
      const agentsRefresh = $('#rt-agents-refresh');
      if (agentsRefresh) {
        agentsRefresh.addEventListener('click', () => {
          this.loadProfiles().catch(() => {});
          const host = this.currentHostId();
          if (this.canProbe(host)) this.probe(host, { force: true }).catch(() => {});
        });
      }
      const profileClose = $('#profile-close');
      if (profileClose) profileClose.addEventListener('click', () => this.closeProfile());
      const profileCancel = $('#profile-cancel');
      if (profileCancel) profileCancel.addEventListener('click', () => this.closeProfile());
      const profileSave = $('#profile-save');
      if (profileSave) profileSave.addEventListener('click', () => { this.saveProfile().catch(() => {}); });
      const profileAgent = $('#profile-agent');
      if (profileAgent) {
        profileAgent.addEventListener('change', () => {
          this._profileModelMenuOpen = false;
          const filter = $('#profile-model-filter');
          if (filter) filter.value = '';
          this.renderProfileAgentFields();
          this.refreshProfileModels({ force: false });
        });
      }
      const profileModelToggle = $('#profile-model-toggle');
      if (profileModelToggle) {
        profileModelToggle.addEventListener('click', () => {
          const select = $('#profile-agent');
          if (select && select.value === 'custom') return;
          this._profileModelMenuOpen = !this._profileModelMenuOpen;
          if (this._profileModelMenuOpen) {
            const filter = $('#profile-model-filter');
            if (filter) filter.value = '';
            this.refreshProfileModels({ force: false });
          } else {
            this.renderProfileModelUI();
          }
        });
      }
      const profileModelFilter = $('#profile-model-filter');
      if (profileModelFilter) {
        profileModelFilter.addEventListener('input', () => this.renderProfileModelUI());
      }
      const profileModelRefresh = $('#profile-model-refresh');
      if (profileModelRefresh) {
        profileModelRefresh.addEventListener('click', () => {
          this.refreshProfileModels({ force: true }).catch(() => {});
        });
      }
      const profileModelManual = $('#profile-model-manual');
      if (profileModelManual) {
        profileModelManual.addEventListener('click', () => {
          this._profileModelMenuOpen = false;
          this.renderProfileModelUI();
          const input = $('#profile-model');
          if (input && typeof input.focus === 'function') input.focus();
        });
      }
      const profileInstructions = $('#profile-instructions');
      if (profileInstructions) {
        profileInstructions.addEventListener('input', () => this.updateProfileInstructionsCount());
      }
      const closeProps = $('#rt-props-close');
      if (closeProps) {
        closeProps.addEventListener('click', () => {
          this._selectedKey = null;
          this._tableKey = '';
          this.renderTable();
          this.renderProps();
        });
      }
      const addClose = $('#rt-add-close');
      if (addClose) addClose.addEventListener('click', () => this.closeAdd());
      const addCancel = $('#rt-add-cancel');
      if (addCancel) addCancel.addEventListener('click', () => this.closeAdd());
      const addSave = $('#rt-add-save');
      if (addSave) addSave.addEventListener('click', () => { this.saveAdd().catch(() => {}); });
      const dispatchClose = $('#dispatch-close');
      if (dispatchClose) dispatchClose.addEventListener('click', () => this.closeDispatch());
      const agentSelect = $('#agents-agent');
      if (agentSelect) {
        agentSelect.addEventListener('change', () => {
          this._dispatchModelMenuOpen = false;
          const filter = $('#agents-model-filter');
          if (filter) filter.value = '';
          this.renderAgentFields();
          this.refreshDispatchModels({ force: false });
        });
      }
      const dispatchModelToggle = $('#agents-model-toggle');
      if (dispatchModelToggle) {
        dispatchModelToggle.addEventListener('click', () => {
          const select = $('#agents-agent');
          if (select && select.value === 'custom') return;
          this._dispatchModelMenuOpen = !this._dispatchModelMenuOpen;
          if (this._dispatchModelMenuOpen) {
            const filter = $('#agents-model-filter');
            if (filter) filter.value = '';
            this.refreshDispatchModels({ force: false });
          } else {
            this.renderDispatchModelUI();
          }
        });
      }
      const dispatchModelFilter = $('#agents-model-filter');
      if (dispatchModelFilter) {
        dispatchModelFilter.addEventListener('input', () => this.renderDispatchModelUI());
      }
      const dispatchModelRefresh = $('#agents-model-refresh');
      if (dispatchModelRefresh) {
        dispatchModelRefresh.addEventListener('click', () => {
          this.refreshDispatchModels({ force: true }).catch(() => {});
        });
      }
      const dispatchModelManual = $('#agents-model-manual');
      if (dispatchModelManual) {
        dispatchModelManual.addEventListener('click', () => {
          this._dispatchModelMenuOpen = false;
          this.renderDispatchModelUI();
          const input = $('#agents-model');
          if (input && typeof input.focus === 'function') input.focus();
        });
      }
      const profileSelect = $('#agents-profile');
      if (profileSelect) {
        profileSelect.addEventListener('change', () => this.selectDispatchProfile(profileSelect.value));
      }
      const prompt = $('#agents-prompt');
      if (prompt) prompt.addEventListener('input', () => this.updatePromptCount());
      const start = $('#agents-start');
      if (start) start.addEventListener('click', () => { this.start().catch(() => {}); });
      const clear = $('#agents-clear');
      if (clear) {
        clear.addEventListener('click', () => {
          const set = (id, value) => {
            const node = $('#' + id);
            if (node) node.value = value;
          };
          set('agents-prompt', '');
          if (this._dispatchProfile) {
            // Clearing the prompt keeps the profile: its defaults are re-applied
            // so the form looks like a fresh dispatch from the same profile.
            this.applyProfileToForm(this._dispatchProfile);
          } else {
            set('agents-cwd', this._dispatchFollow ? '' : (this._dispatch && this._dispatch.cwd ? this._dispatch.cwd : ''));
            set('agents-model', '');
            set('agents-timeout', '300');
            this.refreshDispatchModels({ force: false });
          }
          this.formError('');
          this.updatePromptCount();
          this.renderFollowState();
          if (this._dispatchFollow) this.requestFollowCwd(this.dispatchHost()).catch(() => {});
          const promptNode = $('#agents-prompt');
          if (promptNode && typeof promptNode.focus === 'function') promptNode.focus();
        });
      }
      const followBox = $('#chk-dispatch-follow');
      if (followBox) followBox.addEventListener('change', () => this.toggleDispatchFollow(followBox.checked));
      const hostSelect = $('#agents-host');
      if (hostSelect) {
        hostSelect.addEventListener('change', () => {
          this._dispatchModelMenuOpen = false;
          const filter = $('#agents-model-filter');
          if (filter) filter.value = '';
          this.bindDispatchCwd();
          // A remote host never delegates; leaving local prunes the selection.
          this.renderDelegates();
          // The model list follows the host, and the old host's in-flight
          // request is discarded by the changed host|agent key.
          this.refreshDispatchModels({ force: false });
        });
      }
      const newConn = $('#agents-new-conn');
      if (newConn) {
        newConn.addEventListener('click', () => {
          this.closeDispatch();
          if (App.connections && typeof App.connections.openForm === 'function') App.connections.openForm();
        });
      }
      const scrim = $('#rt-scrim');
      if (scrim) scrim.addEventListener('click', () => {
        this.closeProfile();
        this.closeAdd();
        this.closeDispatch();
      });

      this.updatePromptCount();
      this.updateProfileInstructionsCount();
      // Profiles are page-level configuration: load them once at boot so the
      // strip is populated, and again on every page entry (onShow).
      this.loadProfiles().catch(() => {});
    },
  };

  App.runtimes = runtimes;
  runtimes.init();
})();
