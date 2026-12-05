'use strict';
/* ============================================================
   SSH Remote Studio — 跨主机文件中转站（交互原型）
   Pure front-end simulation. No Tauri, no SSH/SFTP, no file IO
   beyond reading name/size from a local <input type=file>.
   ============================================================ */
(function () {
  /* ---------- Small DOM helpers ---------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'style') node.style.cssText = String(v);
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function icon(name, cls = '') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function fmtBytes(n) {
    const v0 = Number(n) || 0;
    if (v0 <= 0) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = v0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
  }

  function nowStamp() {
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function shortStamp(stamp) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/.exec(String(stamp || ''));
    return m ? `${m[2]}-${m[3]} ${m[4]}` : (stamp || '');
  }

  let uidSeq = 0;
  const uid = (prefix = 't') => `${prefix}${Date.now().toString(36)}${(uidSeq++).toString(36)}`;

  /* ---------- Demo data ---------- */
  const LOCAL_ROOT = 'C:\\Users\\alice\\Desktop';
  const STORAGE_KEY = 'srs.transferStation.v1';
  const MIME = 'application/x-srs-transfer';

  const DEFAULT_SETTINGS = {
    dir: 'D:\\SSH Remote Studio\\transfer-station',
    quotaGB: 10,
    deleteAfterSend: false,
  };

  const CONNECTIONS = {
    local: {
      id: 'local', name: '本机文件', kind: 'local', online: true,
      user: '', host: '', root: LOCAL_ROOT, sub: '本地磁盘 · 来源',
    },
    A: {
      id: 'A', name: 'A', kind: 'remote', online: true,
      user: 'alice', host: 'a-dev', root: '/home/alice/project', sub: 'alice@a-dev',
    },
    B: {
      id: 'B', name: 'B', kind: 'remote', online: true,
      user: 'alice', host: 'b-prod', root: '/srv/app', sub: 'alice@b-prod',
    },
    C: {
      id: 'C', name: 'C', kind: 'remote', online: false,
      user: 'deploy', host: 'c-web', root: '/var/www', sub: 'deploy@c-web',
    },
  };

  const REMOTE_FILES = {
    A: [
      { name: 'src', type: 'dir', children: [
        { name: 'main.rs', size: 12416, mtime: '2026-12-02 21:40' },
        { name: 'util.ts', size: 6144, mtime: '2026-12-02 20:12' },
      ] },
      { name: 'README.md', size: 4301, mtime: '2026-12-03 18:24' },
      { name: 'build.log', size: 131072, mtime: '2026-12-04 08:03' },
      { name: 'config.yaml', size: 1843, mtime: '2026-11-30 10:22' },
      { name: 'assets', type: 'dir', children: [
        { name: 'logo.svg', size: 14336, mtime: '2026-11-29 16:50' },
        { name: 'hero.png', size: 327680, mtime: '2026-11-29 16:52' },
      ] },
    ],
    B: [
      { name: 'src', type: 'dir', children: [
        { name: 'server.js', size: 9820, mtime: '2026-12-01 09:30' },
        { name: 'routes.js', size: 15420, mtime: '2026-12-01 09:31' },
      ] },
      { name: 'README.md', size: 6210, mtime: '2026-12-01 12:10' },
      { name: 'logs', type: 'dir', children: [
        { name: 'app.log', size: 524288, mtime: '2026-12-04 07:55' },
      ] },
      { name: 'package.json', size: 2355, mtime: '2026-12-01 09:12' },
    ],
    C: [
      { name: 'index.html', size: 5120, mtime: '2026-12-02 14:20' },
      { name: 'app.js', size: 18432, mtime: '2026-12-02 14:22' },
      { name: 'styles.css', size: 9030, mtime: '2026-12-02 14:22' },
      { name: 'uploads', type: 'dir', children: [
        { name: 'robots.txt', size: 320, mtime: '2026-11-20 11:00' },
      ] },
    ],
  };

  const LOCAL_FILES = [
    { name: 'design-spec.pdf', size: 2516582, mtime: '2026-12-03 15:40' },
    { name: 'screenshot.png', size: 880640, mtime: '2026-12-04 09:02' },
    { name: 'notes.md', size: 6860, mtime: '2026-12-04 09:20' },
  ];

  function seedEntries() {
    return [
      {
        id: 'seed-release-notes',
        name: 'release-notes.md', size: 25216,
        source: 'A', sourcePath: '/home/alice/project/release-notes.md',
        mtime: '2026-12-03 18:24',
        status: 'ready', progress: 100,
        targets: { B: 'ok' },
        lastTarget: { conn: 'B', dir: '/srv/app', name: 'release-notes.md' },
        failedTarget: null, error: '', sendTarget: null,
      },
      {
        id: 'seed-logo-draft',
        name: 'logo-draft.svg', size: 8601,
        source: 'local', sourcePath: 'C:\\Users\\alice\\Desktop\\logo-draft.svg',
        mtime: '2026-12-04 09:10',
        status: 'ready', progress: 100,
        targets: {},
        lastTarget: null, failedTarget: null, error: '', sendTarget: null,
      },
    ];
  }

  /* ---------- State ---------- */
  const state = {
    active: 'A',
    expanded: { A: new Set(), B: new Set(), C: new Set() },
    selected: { conn: 'A', keys: new Set(), anchor: null },
    entries: seedEntries(),
    traySelected: new Set(),
    trayAnchor: null,
    settings: { ...DEFAULT_SETTINGS },
    collapsed: false,
    drawerOpen: false,
    restored: false,
  };

  const remoteExtra = new Set(); // `${conn}|${dir}|${name}` uploaded during this run
  const timers = new Map();      // entry id -> interval id (fetch or send)

  const dragState = { kind: null, count: 0 };

  /* ---------- Paths & file metadata ---------- */
  const isLocalConn = (id) => CONNECTIONS[id] && CONNECTIONS[id].kind === 'local';
  const sepFor = (id) => (isLocalConn(id) ? '\\' : '/');

  function joinPath(connId, base, name) {
    const sep = sepFor(connId);
    return base.endsWith(sep) ? base + name : base + sep + name;
  }

  function itemsFor(connId, dir) {
    if (isLocalConn(connId)) {
      return dir === LOCAL_ROOT ? LOCAL_FILES : [];
    }
    const root = CONNECTIONS[connId].root;
    if (dir === root) return REMOTE_FILES[connId];
    const top = REMOTE_FILES[connId];
    for (const item of top) {
      const p = joinPath(connId, root, item.name);
      if (item.type === 'dir') {
        if (p === dir) return item.children || [];
        const stack = [{ path: p, children: item.children || [] }];
        while (stack.length) {
          const cur = stack.pop();
          for (const child of cur.children) {
            const cp = joinPath(connId, cur.path, child.name);
            if (child.type === 'dir') {
              if (cp === dir) return child.children || [];
              stack.push({ path: cp, children: child.children || [] });
            }
          }
        }
      }
    }
    return [];
  }

  function fileType(name) {
    const ext = String(name).split('.').pop().toLowerCase();
    if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico'].includes(ext)) return { icon: 'file-image', cls: 'image' };
    if (ext === 'pdf') return { icon: 'file-pdf', cls: 'pdf' };
    if (['rs', 'ts', 'js', 'json', 'yaml', 'yml', 'toml', 'html', 'css', 'sh', 'py', 'go'].includes(ext)) return { icon: 'file-code', cls: 'code' };
    if (ext === 'log') return { icon: 'file-log', cls: 'log' };
    return { icon: 'file', cls: 'doc' };
  }

  function fileExists(connId, dir, name) {
    if (remoteExtra.has(`${connId}|${dir}|${name}`)) return true;
    return itemsFor(connId, dir).some((x) => x.name === name && x.type !== 'dir');
  }

  function suggestedName(name, connId, dir) {
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let i = 1;
    let candidate = `${base} (${i})${ext}`;
    while (fileExists(connId, dir, candidate)) {
      i++;
      candidate = `${base} (${i})${ext}`;
    }
    return candidate;
  }

  /* ---------- Persistence ---------- */
  function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object' || !raw.name) return null;
    const status = raw.status === 'fetching' || raw.status === 'sending' ? 'ready' : raw.status;
    const entry = {
      id: String(raw.id || uid()),
      name: String(raw.name),
      size: Number(raw.size) || 0,
      source: ['A', 'B', 'C', 'local'].includes(raw.source) ? raw.source : 'local',
      sourcePath: String(raw.sourcePath || raw.name),
      mtime: String(raw.mtime || nowStamp()),
      status: ['ready', 'error'].includes(status) ? status : 'ready',
      progress: status === 'ready' ? 100 : (Number(raw.progress) || 0),
      targets: raw.targets && typeof raw.targets === 'object' ? { ...raw.targets } : {},
      lastTarget: raw.lastTarget && typeof raw.lastTarget === 'object' ? { ...raw.lastTarget } : null,
      failedTarget: raw.failedTarget && typeof raw.failedTarget === 'object' ? { ...raw.failedTarget } : null,
      error: String(raw.error || ''),
      sendTarget: null,
    };
    for (const k of Object.keys(entry.targets)) {
      if (!['ok', 'fail'].includes(entry.targets[k])) delete entry.targets[k];
    }
    return entry;
  }

  function load() {
    let parsed = null;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) parsed = JSON.parse(raw);
    } catch { parsed = null; }
    if (parsed && Array.isArray(parsed.entries)) {
      state.entries = parsed.entries.map(normalizeEntry).filter(Boolean);
      if (parsed.settings && typeof parsed.settings === 'object') {
        const s = parsed.settings;
        state.settings = {
          dir: typeof s.dir === 'string' && s.dir.trim() ? s.dir : DEFAULT_SETTINGS.dir,
          quotaGB: Number(s.quotaGB) > 0 ? Number(s.quotaGB) : DEFAULT_SETTINGS.quotaGB,
          deleteAfterSend: !!s.deleteAfterSend,
        };
      }
      state.restored = true;
    } else {
      state.entries = seedEntries();
      save();
    }
  }

  function save() {
    try {
      const entries = state.entries.map((e) => ({
        ...e,
        status: e.status === 'fetching' || e.status === 'sending' ? 'ready' : e.status,
        progress: e.status === 'fetching' || e.status === 'sending' ? 100 : e.progress,
        sendTarget: null,
      }));
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ v: 1, entries, settings: state.settings }));
    } catch { /* file:// storage may be unavailable; prototype still runs */ }
  }

  /* ---------- Toasts ---------- */
  const TOAST_ICONS = { info: 'info', success: 'check-circle', warn: 'alert', error: 'x-circle' };
  function toast(msg, { type = 'info', title = '', timeout = 4200 } = {}) {
    const wrap = $('#toasts');
    while (wrap.children.length >= 5) wrap.firstChild.remove();
    let dismissed = false;
    const node = h('div', { class: `toast ${type}`, style: `--toast-life:${timeout}ms`, role: 'status' },
      icon(TOAST_ICONS[type] || 'info', 'toast-ic'),
      h('div', { class: 'toast-body' },
        title ? h('div', { class: 't-title' }, title) : null,
        h('div', { class: 't-msg' }, msg)),
      h('button', { class: 'toast-x', 'aria-label': '关闭通知', onclick: dismiss }, icon('x')));
    function dismiss() {
      if (dismissed) return;
      dismissed = true;
      node.style.transition = 'opacity .22s, transform .22s';
      node.style.opacity = '0';
      node.style.transform = 'translateX(16px)';
      setTimeout(() => node.remove(), 240);
    }
    wrap.append(node);
    setTimeout(dismiss, timeout);
  }

  /* ---------- Connections ---------- */
  function renderConnections() {
    const list = $('#conn-list');
    list.replaceChildren();
    for (const id of ['A', 'B', 'C']) {
      const c = CONNECTIONS[id];
      const row = h('li', {
        class: `conn-item${state.active === id ? ' active' : ''}${c.online ? '' : ' offline'}`,
        'data-conn': id,
        title: `${id} · ${c.sub}${c.online ? '（在线）' : '（离线）'}`,
      },
        h('span', { class: `dot ${c.online ? 'connected' : 'offline'}` }),
        h('span', { class: `conn-avatar tone-${id === 'A' ? 0 : id === 'B' ? 1 : 2}` }, id),
        h('span', { class: 'conn-meta' },
          h('span', { class: 'conn-name' }, `${id} 主机`),
          h('span', { class: 'conn-sub' }, `${c.sub} · ${c.online ? '在线' : '离线'}`)),
        h('button', {
          class: `conn-power${c.online ? ' on' : ''}`,
          type: 'button',
          'data-act': 'power',
          title: c.online ? `断开 ${id}` : `连接 ${id}`,
          'aria-label': c.online ? `断开 ${id}` : `连接 ${id}`,
          'aria-pressed': c.online ? 'true' : 'false',
        }, icon('power')));
      list.append(row);
    }
    $('#local-entry').classList.toggle('active', state.active === 'local');
  }

  function setActive(id) {
    if (!CONNECTIONS[id] || state.active === id) return;
    state.active = id;
    state.selected = { conn: id, keys: new Set(), anchor: null };
    closeMenus();
    renderConnections();
    renderTabbar();
    renderTree();
    renderToolbarSelection();
    if (state.drawerOpen && window.matchMedia('(max-width: 1099px)').matches) closeDrawer();
  }

  function toggleOnline(id) {
    const c = CONNECTIONS[id];
    if (!c || c.kind === 'local') return;
    c.online = !c.online;
    renderConnections();
    renderTabbar();
    renderTree();
    toast(`${id} 已${c.online ? '连接' : '断开'}`, {
      type: c.online ? 'success' : 'warn',
      title: c.online ? '连接已建立（模拟）' : '连接已断开（模拟）',
    });
    if (state.active === id) {
      if (c.online) {
        toast(`${id} 在线，现在可以把中转站文件拖到目标目录`, { type: 'info', timeout: 3200 });
      } else {
        toast(`${id} 离线，发送会被阻止`, { type: 'warn', timeout: 3200 });
      }
    }
  }

  function renderTabbar() {
    const c = CONNECTIONS[state.active];
    $('#conn-label').textContent = c.kind === 'local'
      ? '本机文件 · 来源'
      : `${c.id} · ${c.user}@${c.host}`;
    const dot = $('#conn-state');
    dot.className = 'state-dot ' + (c.online ? 'connected' : 'offline');
    dot.title = c.online ? '在线' : '离线';
    const banner = $('#offline-banner');
    const showOffline = c.kind === 'remote' && !c.online;
    banner.hidden = !showOffline;
    if (showOffline) {
      $('#offline-text').textContent = `${c.id} 当前离线。连接后可浏览文件并接收中转站文件。`;
      $('#btn-offline-connect').textContent = `连接 ${c.id}`;
    }
  }

  /* ---------- Tree ---------- */
  function flattenTree(connId) {
    const root = CONNECTIONS[connId].root;
    const out = [];
    const walk = (list, base, depth) => {
      for (const item of list || []) {
        const path = joinPath(connId, base, item.name);
        const row = { ...item, path, depth };
        out.push(row);
        if (item.type === 'dir' && state.expanded[connId] && state.expanded[connId].has(path)) {
          walk(item.children || [], path, depth + 1);
        }
      }
    };
    walk(isLocalConn(connId) ? LOCAL_FILES : REMOTE_FILES[connId], root, 0);
    return out;
  }

  function renderTree() {
    const conn = CONNECTIONS[state.active];
    const pane = $('#tree-pane');
    pane.classList.toggle('is-offline', conn.kind === 'remote' && !conn.online);
    $('#tree-path').textContent = conn.root;
    $('#path-input').value = conn.root;
    $('#tree-offline-chip').hidden = !(conn.kind === 'remote' && !conn.online);
    $('#tree-hint').textContent = isLocalConn(state.active)
      ? '本机文件仅作为来源；中转站发送目标是远端主机'
      : (conn.online
        ? '拖拽文件到「中转站」暂存 · 文件夹仅作为上传目标'
        : `连接 ${conn.id} 后可浏览并接收文件`);

    const tree = $('#tree');
    tree.replaceChildren();
    const rows = flattenTree(state.active);
    for (const item of rows) {
      const isDir = item.type === 'dir';
      const selected = !isDir && state.selected.keys.has(item.path);
      const type = isDir ? null : fileType(item.name);
      const row = h('li', {
        class: `tree-row${isDir ? ' folder' : ''}${selected ? ' selected' : ''}`,
        'data-path': item.path,
        'data-dir': isDir ? '1' : '0',
        style: `padding-left:${7 + item.depth * 14}px`,
        draggable: 'true',
        title: isDir ? '文件夹可作为上传目标（文件夹本身二期支持）' : item.path,
      });

      if (isDir) {
        const open = state.expanded[state.active].has(item.path);
        row.append(h('button', {
          class: `twisty${open ? ' open' : ''}`,
          type: 'button',
          'data-act': 'toggle-dir',
          'aria-label': `${open ? '折叠' : '展开'} ${item.name}`,
          'aria-expanded': open ? 'true' : 'false',
        }, icon('chev-r')));
        row.append(h('span', { class: 'ticon dir' }, icon('folder')));
        row.append(h('span', { class: 'tname folder-name' }, item.name));
        row.append(h('span', { class: 'tree-count' }, `${(item.children || []).length} 项`));
      } else {
        const cb = h('input', {
          type: 'checkbox',
          'aria-label': `选择 ${item.name}`,
          'data-act': 'file-check',
        });
        cb.checked = selected;
        row.append(h('label', { class: 'row-check', onclick: (e) => e.stopPropagation() }, cb));
        row.append(h('span', { class: `ticon ${type.cls}` }, icon(type.icon)));
        row.append(h('span', { class: 'tname' }, item.name));
        row.append(h('span', { class: 'tsize' }, fmtBytes(item.size)));
      }

      row.append(h('button', {
        class: 'row-more',
        type: 'button',
        'data-act': 'row-menu',
        title: '更多操作',
        'aria-label': `${item.name} 的更多操作`,
        'aria-haspopup': 'menu',
      }, icon('more')));
      tree.append(row);
    }
  }

  /* ---------- Selection ---------- */
  function visibleFileRows() {
    return flattenTree(state.active).filter((x) => x.type !== 'dir');
  }

  function updateSelectionVisuals() {
    for (const row of $$('#tree .tree-row')) {
      if (row.dataset.dir === '1') continue;
      row.classList.toggle('selected', state.selected.keys.has(row.dataset.path));
      const cb = row.querySelector('input[data-act="file-check"]');
      if (cb) cb.checked = state.selected.keys.has(row.dataset.path);
    }
    renderToolbarSelection();
  }

  function renderToolbarSelection() {
    const keys = state.selected.keys;
    const rows = visibleFileRows();
    const chosen = rows.filter((r) => keys.has(r.path));
    const info = $('#sel-info');
    const btn = $('#btn-add-tray');
    if (!chosen.length) {
      info.textContent = '未选择文件';
      btn.disabled = true;
      btn.querySelector('span').textContent = '加入中转站';
      btn.title = '把所选文件加入中转站';
    } else {
      const size = chosen.reduce((a, b) => a + (Number(b.size) || 0), 0);
      info.textContent = `已选 ${chosen.length} 个 · ${fmtBytes(size)}`;
      btn.disabled = false;
      btn.querySelector('span').textContent = `加入中转站 (${chosen.length})`;
      btn.title = `把所选 ${chosen.length} 个文件加入中转站`;
    }
  }

  function selectFileRow(path, { ctrl = false, shift = false } = {}) {
    const rows = visibleFileRows();
    const keys = state.selected.keys;
    if (shift && state.selected.anchor && state.selected.anchor !== path) {
      const i1 = rows.findIndex((r) => r.path === state.selected.anchor);
      const i2 = rows.findIndex((r) => r.path === path);
      if (i1 >= 0 && i2 >= 0) {
        const [a, b] = i1 < i2 ? [i1, i2] : [i2, i1];
        for (let i = a; i <= b; i++) keys.add(rows[i].path);
      }
    } else if (ctrl) {
      if (keys.has(path)) keys.delete(path); else keys.add(path);
      state.selected.anchor = path;
    } else {
      keys.clear();
      keys.add(path);
      state.selected.anchor = path;
    }
    updateSelectionVisuals();
  }

  function selectedSourceItems() {
    const connId = state.active;
    const rows = visibleFileRows().filter((r) => state.selected.keys.has(r.path));
    const source = isLocalConn(connId) ? 'local' : connId;
    return rows.map((r) => ({
      name: r.name,
      size: r.size,
      mtime: r.mtime,
      path: r.path,
      source,
    }));
  }
  /* ---------- Transfer station rendering ---------- */
  function sourceLabel(src) {
    return src === 'local' ? '本机' : src;
  }

  function buildTargetChips(entry) {
    const wrap = h('span', { class: 'card-targets', 'data-role': 'targets' });
    if (entry.status === 'sending' && entry.sendTarget) {
      wrap.append(h('span', { class: 'tgt sending' }, `${entry.sendTarget.conn} ${entry.progress}%`));
    }
    for (const conn of ['A', 'B', 'C']) {
      const t = entry.targets[conn];
      if (t === 'ok') wrap.append(h('span', { class: 'tgt ok', title: `已发送到 ${conn}` }, `${conn} ✓`));
      else if (t === 'fail') wrap.append(h('span', { class: 'tgt fail', title: `发送到 ${conn} 失败` }, `${conn} 失败`));
    }
    if (!wrap.children.length) wrap.append(h('span', { class: 'tgt none' }, '未发送'));
    return wrap;
  }

  function buildCard(entry) {
    const type = fileType(entry.name);
    const card = h('article', {
      class: 'tp-card',
      'data-id': entry.id,
      role: 'listitem',
      tabindex: '0',
      draggable: 'true',
      'aria-label': `${entry.name}，${fmtBytes(entry.size)}，来源 ${sourceLabel(entry.source)}`,
    });

    const check = h('input', {
      type: 'checkbox',
      'data-act': 'card-check',
      'aria-label': `选择 ${entry.name}`,
    });

    const targets = buildTargetChips(entry);
    card.append(
      h('div', { class: 'card-top' },
        h('label', { class: 'card-check', onclick: (e) => e.stopPropagation() }, check),
        h('span', { class: `file-ic type-${type.cls}` }, icon(type.icon)),
        h('div', { class: 'card-title' },
          h('div', { class: 'card-name', title: entry.name }, entry.name),
          h('div', { class: 'card-sub', title: entry.sourcePath }, entry.sourcePath)),
        h('button', {
          class: 'icon-btn tiny card-more',
          type: 'button',
          'data-act': 'card-menu',
          title: '更多操作',
          'aria-label': `${entry.name} 的更多操作`,
          'aria-haspopup': 'menu',
        }, icon('more'))),
      h('div', { class: 'card-meta' },
        h('span', { class: `src-badge src-${entry.source}` }, sourceLabel(entry.source)),
        h('span', { class: 'meta-text' }, fmtBytes(entry.size)),
        h('span', { class: 'meta-sep' }, '·'),
        h('span', { class: 'meta-text' }, shortStamp(entry.mtime) || '刚加入'),
        targets),
      h('div', { class: 'card-status' },
        h('span', { class: 'status-text', 'data-role': 'status' }),
        h('span', { class: 'spacer' }),
        h('button', { class: 'link-btn', type: 'button', 'data-act': 'cancel-fetch', hidden: true }, '取消')),
      h('div', { class: 'bar', 'data-role': 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', hidden: true },
        h('span')),
      h('div', { class: 'card-error', 'data-role': 'error', hidden: true },
        icon('alert'),
        h('span', { 'data-role': 'error-text' }),
        h('button', { class: 'ghost small retry', type: 'button', 'data-act': 'retry' }, '重试')));
    fillCard(card, entry);
    return card;
  }

  function fillCard(card, entry) {
    const selected = state.traySelected.has(entry.id);
    card.classList.toggle('selected', selected);
    card.classList.toggle('failed', entry.status === 'error');
    card.setAttribute('aria-busy', entry.status === 'fetching' || entry.status === 'sending' ? 'true' : 'false');
    const cb = card.querySelector('input[data-act="card-check"]');
    if (cb) cb.checked = selected;

    const statusEl = card.querySelector('[data-role="status"]');
    const bar = card.querySelector('[data-role="bar"]');
    const barFill = bar ? bar.querySelector('span') : null;
    const cancel = card.querySelector('[data-act="cancel-fetch"]');
    const errBox = card.querySelector('[data-role="error"]');
    const errText = card.querySelector('[data-role="error-text"]');
    const targets = card.querySelector('[data-role="targets"]');

    let text = '已就绪';
    let cls = '';
    if (entry.status === 'fetching') {
      text = `取回中 ${entry.progress}%`;
      cls = 'busy';
    } else if (entry.status === 'sending') {
      text = `上传中 ${entry.progress}%${entry.sendTarget ? ' · ' + entry.sendTarget.conn : ''}`;
      cls = 'busy';
    } else if (entry.status === 'error') {
      text = '发送失败';
      cls = 'err';
    } else if (entry.lastTarget) {
      text = `已就绪 · 已发送 ${entry.lastTarget.conn}`;
      cls = 'ok';
    }
    if (statusEl) {
      statusEl.textContent = text;
      statusEl.className = 'status-text' + (cls ? ' ' + cls : '');
    }

    const showBar = entry.status === 'fetching' || entry.status === 'sending';
    if (bar) {
      bar.hidden = !showBar;
      bar.classList.toggle('sending', entry.status === 'sending');
      bar.setAttribute('aria-valuenow', String(entry.progress || 0));
      if (barFill) barFill.style.width = `${entry.progress || 0}%`;
    }
    if (cancel) cancel.hidden = entry.status !== 'fetching';

    if (errBox && errText) {
      errBox.hidden = entry.status !== 'error';
      errText.textContent = entry.error || '上传失败';
    }
    if (targets) {
      const next = buildTargetChips(entry);
      targets.replaceWith(next);
    }
  }

  function refreshCard(entry) {
    const card = $(`#tp-list .tp-card[data-id="${entry.id}"]`);
    if (card) fillCard(card, entry);
  }

  function refreshTraySelection() {
    for (const card of $$('#tp-list .tp-card')) {
      const entry = state.entries.find((e) => e.id === card.dataset.id);
      if (!entry) continue;
      const on = state.traySelected.has(entry.id);
      card.classList.toggle('selected', on);
      const cb = card.querySelector('input[data-act="card-check"]');
      if (cb) cb.checked = on;
    }
  }

  function totalSize() {
    return state.entries.reduce((sum, e) => sum + (Number(e.size) || 0), 0);
  }

  function updateTrayStats() {
    const n = state.entries.length;
    $('#tp-stats').textContent = `${n} 个文件 · ${fmtBytes(totalSize())}`;
    $('#toggle-count').textContent = String(n);
  }

  function renderTransfer() {
    const list = $('#tp-list');
    list.replaceChildren();
    for (const entry of state.entries) list.append(buildCard(entry));
    const empty = state.entries.length === 0;
    $('#tp-drop').hidden = !empty;
    $('#tp-compact-drop').hidden = empty;
    updateTrayStats();
    renderStatus();
  }

  function renderStatus() {
    const fetching = state.entries.filter((e) => e.status === 'fetching').length;
    const sending = state.entries.filter((e) => e.status === 'sending').length;
    const failed = state.entries.filter((e) => e.status === 'error').length;
    const dot = $('#status-dot');
    const text = $('#status-text');
    let label = '就绪';
    let cls = '';
    if (sending) { label = '上传中…'; cls = 'busy'; }
    else if (fetching) { label = '取回中…'; cls = 'busy'; }
    else if (failed) { label = `${failed} 个发送失败`; cls = 'err'; }
    dot.className = 'status-dot' + (cls ? ' ' + cls : '');
    text.textContent = label;
    $('#status-right').textContent =
      `${state.entries.length} 个文件 · ${fmtBytes(totalSize())} · ` +
      (state.settings.deleteAfterSend ? '发送后删除' : '默认保留');
  }

  /* ---------- Transfer station actions ---------- */
  function stopTimer(id) {
    if (timers.has(id)) {
      clearInterval(timers.get(id));
      timers.delete(id);
    }
  }

  function startFetch(entry, duration = 1200) {
    stopTimer(entry.id);
    entry.status = 'fetching';
    entry.progress = 0;
    entry.sendTarget = null;
    entry.error = '';
    entry.failedTarget = null;
    const started = performance.now();
    const timer = setInterval(() => {
      const p = Math.min(100, Math.round(((performance.now() - started) / duration) * 100));
      entry.progress = p;
      if (p >= 100) {
        stopTimer(entry.id);
        entry.status = 'ready';
        entry.progress = 100;
        save();
      }
      refreshCard(entry);
      renderStatus();
    }, 46);
    timers.set(entry.id, timer);
    refreshCard(entry);
    renderStatus();
  }

  function makeEntry(item, source) {
    return {
      id: uid(),
      name: item.name,
      size: Number(item.size) || 0,
      source,
      sourcePath: item.path || item.name,
      mtime: item.mtime || nowStamp(),
      status: 'ready',
      progress: 0,
      targets: {},
      lastTarget: null,
      failedTarget: null,
      error: '',
      sendTarget: null,
    };
  }

  function addSourceItems(items) {
    if (!items || !items.length) return;
    items = items.filter((x) => x && typeof x.name === 'string' && x.name.trim());
    if (!items.length) return;
    const created = [];
    let skipped = 0;
    for (const item of items) {
      const source = item.source || 'local';
      if (state.entries.some((e) => e.sourcePath === item.path && e.status !== 'error')) {
        skipped++;
        continue;
      }
      const entry = makeEntry(item, source);
      state.entries.unshift(entry);
      created.push({ entry, source });
    }
    if (!created.length) {
      if (skipped) toast('这些文件已经在中转站里了', { type: 'info' });
      return;
    }
    renderTransfer();
    for (const { entry, source } of created) {
      startFetch(entry, source === 'local' ? 420 : 1200);
    }
    save();
    if (created.length === 1) {
      toast(`正在取回：${created[0].entry.name}`, { type: 'info', title: '已加入中转站', timeout: 3000 });
    } else {
      toast(`${created.length} 个文件已加入中转站，正在取回`, { type: 'success', title: '批量暂存' });
    }
    if (skipped) toast(`已跳过 ${skipped} 个重复文件`, { type: 'warn' });
  }

  function addSelectedSources() {
    const items = selectedSourceItems();
    if (!items.length) return;
    addSourceItems(items);
    state.selected.keys.clear();
    state.selected.anchor = null;
    updateSelectionVisuals();
  }

  function removeEntry(id, message) {
    stopTimer(id);
    const idx = state.entries.findIndex((e) => e.id === id);
    if (idx < 0) return;
    state.entries.splice(idx, 1);
    state.traySelected.delete(id);
    save();
    renderTransfer();
    if (message) toast(message, { type: 'info' });
  }

  function cancelFetch(id) {
    const entry = state.entries.find((e) => e.id === id);
    if (!entry || entry.status !== 'fetching') return;
    removeEntry(id, `已取消取回：${entry.name}`);
  }

  function refetchEntry(id) {
    const entry = state.entries.find((e) => e.id === id);
    if (!entry) return;
    if (entry.status === 'fetching' || entry.status === 'sending') {
      toast('该条目正在传输，请稍后再试', { type: 'warn' });
      return;
    }
    startFetch(entry, entry.source === 'local' ? 500 : 1200);
    save();
    toast(`正在重新取回：${entry.name}`, { type: 'info' });
  }

  function simulateFailure(id) {
    const entry = state.entries.find((e) => e.id === id);
    if (!entry) return;
    if (entry.status === 'fetching' || entry.status === 'sending') {
      toast('传输进行中，无法模拟失败', { type: 'warn' });
      return;
    }
    const remoteActive = state.active !== 'local' && CONNECTIONS[state.active].online ? state.active : null;
    const conn = remoteActive || (entry.lastTarget && entry.lastTarget.conn) || 'B';
    const dir = remoteActive
      ? CONNECTIONS[remoteActive].root
      : (entry.lastTarget && entry.lastTarget.dir) || CONNECTIONS[conn].root;
    entry.status = 'error';
    entry.progress = 0;
    entry.sendTarget = null;
    entry.error = '上传失败：远端拒绝写入（EACCES，模拟错误）';
    entry.targets[conn] = 'fail';
    entry.failedTarget = { conn, dir, name: entry.name };
    save();
    refreshCard(entry);
    renderStatus();
    toast(`模拟失败：${entry.name} → ${conn} · ${dir}`, { type: 'error', title: '发送失败' });
  }

  function retryEntry(id) {
    const entry = state.entries.find((e) => e.id === id);
    if (!entry) return;
    const target = entry.failedTarget
      || (state.active !== 'local'
        ? { conn: state.active, dir: CONNECTIONS[state.active].root, name: entry.name }
        : null);
    if (!target) {
      toast('请先切换到 A / B / C 主机再重试', { type: 'warn' });
      return;
    }
    if (!CONNECTIONS[target.conn].online) {
      toast(`连接 ${target.conn} 后可重试`, { type: 'warn' });
      return;
    }
    sendEntries([id], target.conn, target.dir);
  }

  /* ---------- Send flow ---------- */
  function animateSend(entry, connId, dir, name) {
    return new Promise((resolve) => {
      stopTimer(entry.id);
      entry.status = 'sending';
      entry.progress = 0;
      entry.error = '';
      entry.sendTarget = { conn: connId, dir, name };
      refreshCard(entry);
      renderStatus();
      const duration = 1050;
      const started = performance.now();
      const timer = setInterval(() => {
        let p = Math.min(100, Math.round(((performance.now() - started) / duration) * 100));
        entry.progress = p;
        if (p >= 100) {
          stopTimer(entry.id);
          resolve(true);
          return;
        }
        refreshCard(entry);
      }, 40);
      timers.set(entry.id, timer);
    });
  }

  function markSendSuccess(entry, connId, dir, name) {
    entry.status = 'ready';
    entry.progress = 100;
    entry.sendTarget = null;
    entry.error = '';
    entry.failedTarget = null;
    entry.targets[connId] = 'ok';
    entry.lastTarget = { conn: connId, dir, name };
    remoteExtra.add(`${connId}|${dir}|${name}`);
    if (state.settings.deleteAfterSend) {
      removeEntry(entry.id);
      return;
    }
    save();
    refreshCard(entry);
  }

  function markSendFailure(entry, connId, dir, name) {
    entry.status = 'error';
    entry.progress = 0;
    entry.sendTarget = null;
    entry.error = '上传失败：远端拒绝写入（EACCES，模拟错误）';
    entry.targets[connId] = 'fail';
    entry.failedTarget = { conn: connId, dir, name };
    save();
    refreshCard(entry);
    toast(`上传失败：${entry.name} → ${connId}${dir}`, { type: 'error', title: '发送失败' });
  }

  async function sendEntries(ids, connId, dir) {
    const conn = CONNECTIONS[connId];
    if (!conn || conn.kind === 'local') {
      toast('本机文件只能作为来源，请选择 A / B / C 作为目标', { type: 'warn' });
      return;
    }
    if (!conn.online) {
      toast(`连接 ${connId} 后可发送`, { type: 'warn' });
      return;
    }
    const wanted = ids.map((id) => state.entries.find((e) => e.id === id)).filter(Boolean);
    if (!wanted.length) return;
    const queue = wanted.filter((e) => e.status === 'ready' || e.status === 'error');
    if (!queue.length) {
      toast('所选条目正在取回或上传，请稍后再试', { type: 'warn' });
      return;
    }

    closeMenus();
    let apply = null; // { action: 'skip' | 'overwrite' | 'rename' }
    let sent = 0;
    let skipped = 0;
    let failed = 0;
    let canceled = false;

    for (const entry of queue) {
      if (!CONNECTIONS[connId].online) {
        toast(`连接 ${connId} 已断开，发送中止`, { type: 'warn' });
        canceled = true;
        break;
      }
      let name = entry.name;
      if (fileExists(connId, dir, name)) {
        let decision = apply;
        const fromApplyAll = !!apply;
        if (!decision) {
          const res = await conflictDialog(entry, connId, dir, name);
          if (res.cancel) {
            canceled = true;
            break;
          }
          decision = { action: res.action, newName: res.newName || '' };
          if (res.applyAll) apply = { action: res.action };
        }
        if (decision.action === 'skip') {
          skipped++;
          continue;
        }
        if (decision.action === 'rename') {
          // "应用到全部" renames each conflicting file individually; the first
          // file keeps exactly the name the user typed.
          name = fromApplyAll ? suggestedName(entry.name, connId, dir) : decision.newName;
          if (!name) name = suggestedName(entry.name, connId, dir);
          if (fileExists(connId, dir, name)) name = suggestedName(name, connId, dir);
        } else {
          name = entry.name;
        }
      }

      // A previous failure badge is cleared as soon as a new attempt starts.
      delete entry.targets[connId];
      const ok = await animateSend(entry, connId, dir, name);
      if (ok) {
        sent++;
        markSendSuccess(entry, connId, dir, name);
      } else {
        failed++;
        markSendFailure(entry, connId, dir, name);
      }
    }

    save();
    renderTransfer();
    if (canceled) {
      toast(sent ? `已取消剩余发送，已完成 ${sent} 个` : '已取消发送', { type: 'warn' });
      return;
    }
    if (queue.length === 1 && sent === 1 && !skipped && !failed) {
      toast(`已发送到 ${connId}`, { type: 'success', title: '发送完成' });
      return;
    }
    const parts = [];
    if (sent) parts.push(`已发送 ${sent} 个`);
    if (skipped) parts.push(`跳过 ${skipped} 个`);
    if (failed) parts.push(`失败 ${failed} 个`);
    toast(`${parts.join('，') || '没有文件被发送'} → ${connId} · ${dir}`, {
      type: failed ? 'warn' : (sent ? 'success' : 'info'),
      title: '批量发送结果',
    });
  }
  /* ---------- Modal plumbing ---------- */
  let activeModalKeyHandler = null;

  function openModal({ title, iconName = 'info', warn = false, body, buttons = [], width = 460, onClose }) {
    const overlay = $('#modal-overlay');
    const modal = $('#modal');
    const previousFocus = document.activeElement;
    if (activeModalKeyHandler) {
      document.removeEventListener('keydown', activeModalKeyHandler);
      activeModalKeyHandler = null;
    }
    modal.style.width = width + 'px';
    modal.replaceChildren();

    let closed = false;
    const close = (reason = 'close') => {
      if (closed) return;
      closed = true;
      overlay.hidden = true;
      modal.replaceChildren();
      overlay.onclick = null;
      if (activeModalKeyHandler === onKey) {
        document.removeEventListener('keydown', onKey);
        activeModalKeyHandler = null;
      }
      if (typeof onClose === 'function') onClose(reason);
      setTimeout(() => {
        if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
          previousFocus.focus();
        }
      }, 0);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close('escape');
      }
    };
    activeModalKeyHandler = onKey;
    document.addEventListener('keydown', onKey);

    modal.append(h('div', { class: `modal-head${warn ? ' warn' : ''}` }, icon(iconName), title));
    const bodyWrap = h('div', { class: 'modal-body' });
    bodyWrap.append(body);
    modal.append(bodyWrap);
    if (buttons.length) {
      const foot = h('div', { class: 'modal-foot' });
      for (const b of buttons) {
        foot.append(h('button', {
          class: b.class || 'ghost',
          type: 'button',
          onclick: () => { if (b.onClick) b.onClick(close); else close(); },
        }, b.label));
      }
      modal.append(foot);
    }
    overlay.hidden = false;
    overlay.onclick = (e) => { if (e.target === overlay) close('overlay'); };
    setTimeout(() => {
      const first = modal.querySelector('input:not([disabled]), select, textarea, button');
      if (first) first.focus();
    }, 24);
    return { close, modal };
  }

  /* ---------- Conflict dialog ---------- */
  function conflictDialog(entry, connId, dir, targetName) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const targetPath = joinPath(connId, dir, targetName);
      const existing = itemsFor(connId, dir).find((x) => x.name === targetName && x.type !== 'dir');

      const renameInput = h('input', {
        type: 'text',
        value: suggestedName(entry.name, connId, dir),
        spellcheck: 'false',
        'aria-label': '新的文件名',
      });
      const renameWrap = h('div', { class: 'rename-wrap', hidden: true }, renameInput);

      const radio = (value, title, desc, checked) => {
        const input = h('input', { type: 'radio', name: 'conflict-action', value });
        input.checked = checked;
        const choice = h('label', { class: `choice${checked ? ' checked' : ''}` },
          input,
          h('div', { class: 'choice-body' },
            h('div', { class: 'choice-title' }, title),
            h('div', { class: 'choice-desc' }, desc)));
        return { choice, input };
      };

      const skip = radio('skip', '跳过这个文件', '保留目标主机上的现有文件，不发送这一条。', true);
      const overwrite = radio('overwrite', '覆盖目标文件', '用中转站副本替换现有文件，此操作不可撤销。', false);
      const rename = radio('rename', '重命名后发送', '保留目标文件，以新名称写入。', false);
      const choices = h('div', { class: 'choice-list' }, skip.choice, overwrite.choice, rename.choice, renameWrap);

      const applyAll = h('input', { type: 'checkbox', 'aria-label': '应用到本批次的其余冲突' });
      const applyLabel = h('label', { class: 'apply-all' }, applyAll, '应用到本批次的其余冲突');

      const sync = () => {
        const value = (choices.querySelector('input[name="conflict-action"]:checked') || {}).value || 'skip';
        for (const item of [skip, overwrite, rename]) item.choice.classList.toggle('checked', item.input.checked);
        renameWrap.hidden = value !== 'rename';
        if (value === 'rename') setTimeout(() => renameInput.focus(), 0);
      };
      choices.addEventListener('change', sync);

      const body = h('div', {},
        h('p', { class: 'modal-sub' }, '目标目录中已经存在同名文件。默认不会覆盖，请明确选择处理方式。'),
        h('dl', { class: 'conflict-grid' },
          h('dt', {}, '源路径'), h('dd', {}, entry.sourcePath),
          h('dt', {}, '目标路径'), h('dd', {}, targetPath),
          h('dt', {}, '源文件'), h('dd', {}, `${fmtBytes(entry.size)} · ${shortStamp(entry.mtime)}`),
          h('dt', {}, '目标文件'), h('dd', {}, existing
            ? `${fmtBytes(existing.size)} · ${shortStamp(existing.mtime)}`
            : '已存在（模拟）')),
        h('div', { class: 'conflict-note' },
          icon('alert'),
          h('span', {}, '覆盖会替换远端文件且不可撤销。若不确定，请保持「跳过」或选择「重命名」。')),
        choices,
        applyLabel);

      openModal({
        title: '目标已存在同名文件',
        iconName: 'alert',
        warn: true,
        width: 520,
        body,
        onClose: (reason) => {
          if (reason !== 'resolved') finish({ cancel: true });
        },
        buttons: [
          {
            label: '取消',
            class: 'ghost',
            onClick: (close) => {
              finish({ cancel: true });
              close('resolved');
            },
          },
          {
            label: '继续',
            class: 'primary',
            onClick: (close) => {
              const value = (choices.querySelector('input[name="conflict-action"]:checked') || {}).value || 'skip';
              let newName = '';
              if (value === 'rename') {
                newName = renameInput.value.trim();
                if (!newName) {
                  toast('请输入新的文件名', { type: 'warn' });
                  renameInput.focus();
                  return;
                }
                if (/[\\/]/.test(newName)) {
                  toast('文件名不能包含路径分隔符', { type: 'warn' });
                  renameInput.focus();
                  return;
                }
              }
              finish({ action: value, newName, applyAll: applyAll.checked });
              close('resolved');
            },
          },
        ],
      });
      sync();
    });
  }

  /* ---------- Popover menus ---------- */
  function closeMenus() {
    $('#entry-menu').hidden = true;
    $('#file-menu').hidden = true;
  }

  function openPopover(menu, anchor, items, head) {
    closeMenus();
    menu.replaceChildren();
    if (head) menu.append(h('div', { class: 'menu-head', title: head }, head));
    for (const item of items) {
      if (item.sep) {
        menu.append(h('div', { class: 'menu-sep' }));
        continue;
      }
      const cls = 'menu-item' + (item.danger ? ' danger' : '') + (item.warn ? ' warn' : '');
      const btn = h('button', {
        class: cls,
        type: 'button',
        role: 'menuitem',
        disabled: !!item.disabled,
        title: item.title || item.label,
        onclick: () => {
          closeMenus();
          if (item.onClick) item.onClick();
        },
      }, icon(item.icon || 'info'), h('span', {}, item.label), item.hint ? h('span', { class: 'menu-hint' }, item.hint) : null);
      menu.append(btn);
    }
    menu.hidden = false;
    const r = anchor.getBoundingClientRect();
    const mr = menu.getBoundingClientRect();
    const left = Math.min(window.innerWidth - mr.width - 8, Math.max(8, r.right - mr.width));
    let top = r.bottom + 4;
    if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - mr.height - 4);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function openEntryMenu(entry, anchor) {
    if (!entry) return;
    const busy = entry.status === 'fetching' || entry.status === 'sending';
    openPopover($('#entry-menu'), anchor, [
      { label: '重新取回', icon: 'refresh', disabled: busy, onClick: () => refetchEntry(entry.id) },
      {
        label: '发送到当前主机',
        icon: 'upload',
        hint: state.active === 'local' ? '本机' : state.active,
        disabled: state.active === 'local',
        onClick: () => {
          if (state.active === 'local') {
            toast('请先切换到 A / B / C 主机', { type: 'warn' });
            return;
          }
          sendEntries([entry.id], state.active, CONNECTIONS[state.active].root);
        },
      },
      { label: '删除条目', icon: 'trash', danger: true, onClick: () => removeEntry(entry.id, `已从中转站删除：${entry.name}`) },
      { sep: true },
      { label: '模拟发送失败', icon: 'alert', warn: true, disabled: busy, onClick: () => simulateFailure(entry.id) },
    ], entry.name);
  }

  function sendTrayToDir(dirPath) {
    const conn = CONNECTIONS[state.active];
    if (conn.kind === 'local') {
      toast('本机文件只能作为来源，请切换到 A / B / C 主机', { type: 'warn' });
      return;
    }
    const ids = state.traySelected.size
      ? [...state.traySelected]
      : state.entries.filter((e) => e.status === 'ready' || e.status === 'error').map((e) => e.id);
    if (!ids.length) {
      toast('中转站里没有可发送的条目', { type: 'info' });
      return;
    }
    sendEntries(ids, state.active, dirPath);
  }

  function openFileMenu(path, anchor) {
    const row = flattenTree(state.active).find((x) => x.path === path);
    if (!row) return;
    if (row.type === 'dir') {
      const conn = CONNECTIONS[state.active];
      const sendable = state.entries.filter((e) => e.status === 'ready' || e.status === 'error').length;
      openPopover($('#file-menu'), anchor, [
        {
          label: '发送中转站条目到这里',
          icon: 'download',
          disabled: conn.kind === 'local' || sendable === 0,
          hint: conn.kind === 'local' ? '本机' : `${sendable} 项`,
          onClick: () => sendTrayToDir(path),
        },
        { label: '加入中转站', icon: 'inbox', disabled: true, hint: '文件夹二期' },
      ], path);
      return;
    }
    const chosen = state.selected.keys.has(path) ? state.selected.keys.size : 1;
    openPopover($('#file-menu'), anchor, [
      {
        label: chosen > 1 ? `加入中转站 (${chosen})` : '加入中转站',
        icon: 'inbox',
        onClick: () => {
          if (!state.selected.keys.has(path)) selectFileRow(path);
          addSelectedSources();
        },
      },
      { label: '查看完整路径', icon: 'info', onClick: () => toast(path, { type: 'info', title: row.name, timeout: 5200 }) },
    ], path);
  }

  /* ---------- Clear / reset ---------- */
  function clearEntries() {
    for (const entry of state.entries) stopTimer(entry.id);
    state.entries = [];
    state.traySelected.clear();
    state.trayAnchor = null;
    save();
    renderTransfer();
    closeMenus();
  }

  function confirmClearModal() {
    if (!state.entries.length) {
      toast('中转站已经是空的', { type: 'info' });
      return;
    }
    const count = state.entries.length;
    const size = totalSize();
    openModal({
      title: '清空中转站？',
      iconName: 'trash',
      warn: true,
      width: 470,
      body: h('div', {},
        h('p', { class: 'modal-sub' }, `将从本机缓存中删除 ${count} 个条目（共 ${fmtBytes(size)}）。`),
        h('div', { class: 'conflict-note' },
          icon('alert'),
          h('span', {}, '只删除本机缓存，不会影响源主机与目标主机上的文件。此操作不可撤销。'))),
      buttons: [
        { label: '取消', class: 'ghost' },
        {
          label: '清空',
          class: 'ghost danger',
          onClick: (close) => {
            clearEntries();
            close();
            toast(`已清空 ${count} 个中转条目`, { type: 'success' });
          },
        },
      ],
    });
  }

  function resetDemo() {
    for (const entry of state.entries) stopTimer(entry.id);
    state.entries = seedEntries();
    state.settings = { ...DEFAULT_SETTINGS };
    state.expanded = { A: new Set(), B: new Set(), C: new Set() };
    state.selected = { conn: 'A', keys: new Set(), anchor: null };
    state.traySelected.clear();
    state.trayAnchor = null;
    state.active = 'A';
    state.collapsed = false;
    state.drawerOpen = false;
    CONNECTIONS.A.online = true;
    CONNECTIONS.B.online = true;
    CONNECTIONS.C.online = false;
    remoteExtra.clear();
    save();
    renderConnections();
    renderTabbar();
    renderTree();
    renderToolbarSelection();
    renderTransfer();
    applyPanelState();
    closeMenus();
    toast('演示数据已重置：A/B 在线，C 离线，设置恢复默认', { type: 'success', title: '重置完成' });
  }

  /* ---------- Settings dialog ---------- */
  function openSettings() {
    closeMenus();
    const current = state.settings;
    const dirInput = h('input', { type: 'text', value: current.dir, spellcheck: 'false' });
    const quotaInput = h('input', { type: 'number', value: String(current.quotaGB), min: '1', max: '1024', step: '1' });
    const deleteSwitch = h('input', { type: 'checkbox' });
    deleteSwitch.checked = current.deleteAfterSend;
    const usageEl = h('div', { class: 'usage-line' });

    const updateUsage = () => {
      const q = parseFloat(quotaInput.value);
      usageEl.textContent = `当前占用 ${fmtBytes(totalSize())} / ${q > 0 ? q : 0} GB`;
    };
    quotaInput.addEventListener('input', updateUsage);

    const clearBtn = h('button', { class: 'ghost small danger', type: 'button' }, icon('trash'), '清空中转站');
    const resetBtn = h('button', { class: 'ghost small', type: 'button' }, icon('refresh'), '重置演示');
    const confirmHost = h('div', {});

    const showInlineConfirm = (message, okLabel, onConfirm) => {
      confirmHost.replaceChildren();
      const box = h('div', { class: 'inline-confirm' },
        h('span', {}, message),
        h('button', {
          class: 'ghost small',
          type: 'button',
          onclick: () => box.remove(),
        }, '取消'),
        h('button', {
          class: 'ghost small danger',
          type: 'button',
          onclick: () => {
            box.remove();
            onConfirm();
          },
        }, okLabel));
      confirmHost.append(box);
    };

    clearBtn.addEventListener('click', () => {
      if (!state.entries.length) {
        toast('中转站已经是空的', { type: 'info' });
        return;
      }
      showInlineConfirm(
        `确认清空？将删除本机缓存中的 ${state.entries.length} 个条目，不影响源/目标主机文件。`,
        '确认清空',
        () => {
          const n = state.entries.length;
          clearEntries();
          updateUsage();
          toast(`已清空 ${n} 个中转条目`, { type: 'success' });
        });
    });

    let modalApi = null;
    resetBtn.addEventListener('click', () => {
      showInlineConfirm(
        '确认重置演示？会恢复种子条目、默认设置，并让 A/B 上线、C 离线。',
        '确认重置',
        () => {
          if (modalApi) modalApi.close();
          resetDemo();
        });
    });

    const body = h('div', {},
      h('div', { class: 'set-section' },
        h('div', { class: 'set-title' }, '存储'),
        h('div', { class: 'field' },
          h('label', {}, '中转站目录（本机）'),
          dirInput,
          h('div', { class: 'field-hint' }, '仅本机路径。原型不会真正创建目录或写入文件。')),
        h('div', { class: 'field' },
          h('label', {}, '容量上限（GB）'),
          quotaInput,
          h('div', { class: 'field-hint' }, '用于占用提示；原型不做强制配额拦截。'),
          usageEl)),
      h('div', { class: 'set-section' },
        h('div', { class: 'set-title' }, '保留策略'),
        h('label', { class: 'switch' },
          deleteSwitch,
          h('span', { class: 'switch-track' }, h('span', { class: 'switch-thumb' })),
          h('span', { class: 'switch-label' }, '发送成功后删除中转条目')),
        h('div', { class: 'field-hint' }, '默认关闭。关闭时条目在发送后保留，可再次发送到其他主机或重复触发冲突。')),
      h('div', { class: 'set-section' },
        h('div', { class: 'set-title' }, '安全提示'),
        h('div', { class: 'warn-box' },
          icon('lock'),
          h('span', {}, '中转站文件以明文缓存在本机目录，不加密。请避免长期存放敏感文件；删除或清空只移除本机缓存，不影响源与目标主机。'))),
      h('div', { class: 'set-section' },
        h('div', { class: 'set-title' }, '危险操作'),
        h('div', { class: 'danger-zone' },
          h('div', { class: 'danger-row' },
            h('span', { class: 'danger-note' }, '只删除本机缓存，不影响源/目标主机文件。'),
            clearBtn),
          h('div', { class: 'danger-row', style: 'margin-top:9px' },
            h('span', { class: 'danger-note' }, '恢复初始种子数据与默认设置。'),
            resetBtn),
          confirmHost)));

    updateUsage();
    modalApi = openModal({
      title: '中转站设置',
      iconName: 'settings',
      width: 540,
      body,
      buttons: [
        { label: '取消', class: 'ghost' },
        {
          label: '保存设置',
          class: 'primary',
          onClick: (close) => {
            const dir = dirInput.value.trim();
            if (!dir) {
              toast('请输入中转站目录', { type: 'warn' });
              dirInput.focus();
              return;
            }
            const q = parseFloat(quotaInput.value);
            if (!(q > 0) || q > 1024) {
              toast('容量上限需在 1–1024 GB 之间', { type: 'warn' });
              quotaInput.focus();
              return;
            }
            state.settings = {
              dir,
              quotaGB: q,
              deleteAfterSend: deleteSwitch.checked,
            };
            save();
            close();
            renderStatus();
            toast('中转站设置已保存', { type: 'success' });
          },
        },
      ],
    });
  }

  /* ---------- Drag & drop ---------- */
  const MIME_SOURCE = MIME + '-source';
  const MIME_TRAY = MIME + '-tray';

  function hasType(dt, type) {
    try {
      return Array.from(dt.types || []).some((t) => String(t).toLowerCase() === type.toLowerCase());
    } catch { return false; }
  }

  function isFileDrag(dt) {
    return hasType(dt, 'Files');
  }

  function setPayload(dt, mime, payload) {
    const json = JSON.stringify(payload);
    try {
      dt.setData(mime, json);
      dt.setData('text/plain', json);
    } catch { /* ignore */ }
    dt.effectAllowed = 'copy';
  }

  function readPayload(dt, mime) {
    try {
      const raw = dt.getData(mime) || dt.getData('text/plain');
      if (!raw) return null;
      const data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : null;
    } catch { return null; }
  }

  function positionAffordances(x, y) {
    for (const id of ['#drag-badge', '#drop-label']) {
      const el = $(id);
      if (el && !el.hidden) {
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
      }
    }
  }

  function showDragBadge(text, x, y) {
    const badge = $('#drag-badge');
    $('#drag-badge-text').textContent = text;
    badge.hidden = false;
    positionAffordances(x, y);
  }

  function showDropLabel(text, warn, x, y) {
    const label = $('#drop-label');
    label.hidden = false;
    label.classList.toggle('warn', !!warn);
    $('#drop-label-text').textContent = text;
    positionAffordances(x, y);
  }

  function hideDropLabel() {
    $('#drop-label').hidden = true;
  }

  function startSourceDrag(e, row) {
    const isDir = row.dataset.dir === '1';
    if (isDir) {
      e.preventDefault();
      toast('文件夹二期支持；可把中转站文件拖到文件夹行作为上传目标', { type: 'warn' });
      return;
    }
    const conn = CONNECTIONS[state.active];
    if (conn.kind === 'remote' && !conn.online) {
      e.preventDefault();
      toast(`连接 ${conn.id} 后才能取回远端文件`, { type: 'warn' });
      return;
    }
    const path = row.dataset.path;
    let items;
    if (state.selected.keys.has(path) && state.selected.keys.size > 1) {
      items = selectedSourceItems();
    } else {
      const item = visibleFileRows().find((x) => x.path === path);
      if (!item) return;
      items = [{
        name: item.name,
        size: item.size,
        mtime: item.mtime,
        path: item.path,
        source: isLocalConn(state.active) ? 'local' : state.active,
      }];
    }
    setPayload(e.dataTransfer, MIME_SOURCE, { kind: 'source', items });
    dragState.kind = 'source';
    dragState.count = items.length;
    showDragBadge(`${items.length} 个文件`, e.clientX, e.clientY);
  }

  function startCardDrag(e, card) {
    const id = card.dataset.id;
    const ids = state.traySelected.has(id) ? [...state.traySelected] : [id];
    setPayload(e.dataTransfer, MIME_TRAY, { kind: 'tray', ids });
    dragState.kind = 'tray';
    dragState.count = ids.length;
    card.classList.add('dragging');
    showDragBadge(`${ids.length} 个待发送`, e.clientX, e.clientY);
  }

  function clearDragHighlight() {
    hideDropLabel();
    for (const row of $$('.tree-row.drop-hot')) row.classList.remove('drop-hot', 'drop-disabled');
    $('#tree-pane').classList.remove('tray-drag');
    $('#tree-drop-hint').hidden = true;
    $('#tree-drop-hint').classList.remove('warn');
    $('#tp-drop').classList.remove('drag-over');
    $('#tp-compact-drop').classList.remove('drag-over');
  }

  function clearDragState() {
    $('#drag-badge').hidden = true;
    clearDragHighlight();
    for (const card of $$('.tp-card.dragging')) card.classList.remove('dragging');
    dragState.kind = null;
    dragState.count = 0;
  }

  function localItemsFromFiles(files) {
    return Array.from(files || []).map((f) => ({
      name: f.name,
      size: f.size,
      mtime: nowStamp(),
      path: joinPath('local', LOCAL_ROOT, f.name),
      source: 'local',
    }));
  }

  function bindDragAndDrop() {
    const treePane = $('#tree-pane');

    treePane.addEventListener('dragover', (e) => {
      if (!hasType(e.dataTransfer, MIME_TRAY)) return;
      e.preventDefault();
      const conn = CONNECTIONS[state.active];
      const folderRow = e.target.closest && e.target.closest('.tree-row[data-dir="1"]');
      for (const row of $$('.tree-row.drop-hot')) row.classList.remove('drop-hot', 'drop-disabled');
      if (folderRow) folderRow.classList.add('drop-hot');
      treePane.classList.add('tray-drag');

      const dir = folderRow ? folderRow.dataset.path : conn.root;
      let labelText;
      let warn = false;
      let allowed = true;
      if (conn.kind === 'local') {
        labelText = '本机只能作为来源';
        warn = true;
        allowed = false;
      } else if (!conn.online) {
        labelText = `连接 ${conn.id} 后可发送`;
        warn = true;
        allowed = false;
        if (folderRow) folderRow.classList.add('drop-disabled');
      } else {
        labelText = `上传到 ${dir}`;
      }
      e.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
      const hint = $('#tree-drop-hint');
      hint.hidden = false;
      hint.classList.toggle('warn', warn);
      hint.querySelector('span').textContent = labelText;
      showDropLabel(labelText, warn, e.clientX, e.clientY);
    });

    treePane.addEventListener('dragleave', (e) => {
      if (!treePane.contains(e.relatedTarget)) {
        hideDropLabel();
        for (const row of $$('.tree-row.drop-hot')) row.classList.remove('drop-hot', 'drop-disabled');
        treePane.classList.remove('tray-drag');
        $('#tree-drop-hint').hidden = true;
      }
    });

    treePane.addEventListener('drop', (e) => {
      if (!hasType(e.dataTransfer, MIME_TRAY)) return;
      e.preventDefault();
      const payload = readPayload(e.dataTransfer, MIME_TRAY);
      const conn = CONNECTIONS[state.active];
      const folderRow = e.target.closest && e.target.closest('.tree-row[data-dir="1"]');
      const dir = folderRow ? folderRow.dataset.path : conn.root;
      clearDragHighlight();
      $('#drag-badge').hidden = true;
      if (!payload || !Array.isArray(payload.ids) || !payload.ids.length) return;
      if (conn.kind === 'local') {
        toast('本机文件只能作为来源，请切换到 A / B / C 主机', { type: 'warn' });
        return;
      }
      if (!conn.online) {
        toast(`连接 ${conn.id} 后可发送`, { type: 'warn' });
        return;
      }
      sendEntries(payload.ids, conn.id, dir);
    });

    const panelBody = $('#tp-body');

    panelBody.addEventListener('dragover', (e) => {
      const dt = e.dataTransfer;
      const sourceDrag = hasType(dt, MIME_SOURCE) || isFileDrag(dt);
      if (!sourceDrag) return;
      e.preventDefault();
      dt.dropEffect = 'copy';
      $('#tp-drop').classList.add('drag-over');
      $('#tp-compact-drop').classList.add('drag-over');
      const n = dragState.kind === 'source' ? dragState.count : (dt.files ? dt.files.length : 0);
      showDropLabel(n ? `松开以暂存 ${n} 个文件` : '松开以暂存文件', false, e.clientX, e.clientY);
    });

    panelBody.addEventListener('dragleave', (e) => {
      if (!panelBody.contains(e.relatedTarget)) {
        $('#tp-drop').classList.remove('drag-over');
        $('#tp-compact-drop').classList.remove('drag-over');
        hideDropLabel();
      }
    });

    panelBody.addEventListener('drop', (e) => {
      const dt = e.dataTransfer;
      const hasFiles = dt.files && dt.files.length > 0;
      const hasSource = hasType(dt, MIME_SOURCE);
      if (!hasFiles && !hasSource) return;
      e.preventDefault();
      $('#tp-drop').classList.remove('drag-over');
      $('#tp-compact-drop').classList.remove('drag-over');
      hideDropLabel();
      $('#drag-badge').hidden = true;
      if (hasFiles) {
        addSourceItems(localItemsFromFiles(dt.files));
        return;
      }
      const payload = readPayload(dt, MIME_SOURCE);
      if (payload && Array.isArray(payload.items)) addSourceItems(payload.items);
    });

    const tree = $('#tree');
    tree.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.tree-row');
      if (!row) return;
      startSourceDrag(e, row);
    });

    const list = $('#tp-list');
    list.addEventListener('dragstart', (e) => {
      const card = e.target.closest('.tp-card');
      if (!card) return;
      startCardDrag(e, card);
    });
  }

  /* ---------- Drawer / panel ---------- */
  function isDrawerMode() {
    return window.matchMedia('(max-width: 1099px)').matches;
  }

  function applyPanelState() {
    const narrow = isDrawerMode();
    if (!narrow) state.drawerOpen = false;
    document.body.classList.toggle('tp-drawer', narrow);
    document.body.classList.toggle('tp-open', narrow && state.drawerOpen);
    document.body.classList.toggle('tp-collapsed', !narrow && state.collapsed);
    const panel = $('#transfer-panel');
    panel.classList.toggle('collapsed', !narrow && state.collapsed);
    panel.classList.toggle('open', narrow && state.drawerOpen);
    const offscreen = narrow && !state.drawerOpen;
    panel.inert = offscreen;
    panel.setAttribute('aria-hidden', offscreen ? 'true' : 'false');
    $('#drawer-scrim').classList.toggle('open', narrow && state.drawerOpen);
    $('#drawer-scrim').hidden = !(narrow && state.drawerOpen);
    const toggle = $('#btn-transfer-toggle');
    toggle.classList.toggle('active', narrow ? state.drawerOpen : !state.collapsed);
    toggle.setAttribute('aria-expanded', String(narrow ? state.drawerOpen : !state.collapsed));
    const collapseBtn = $('#tp-collapse');
    collapseBtn.setAttribute('aria-expanded', String(narrow ? state.drawerOpen : !state.collapsed));
    collapseBtn.title = narrow
      ? (state.drawerOpen ? '关闭中转站' : '打开中转站')
      : (state.collapsed ? '展开中转站' : '折叠中转站');
    collapseBtn.setAttribute('aria-label', collapseBtn.title);
  }

  function togglePanel() {
    if (isDrawerMode()) {
      state.drawerOpen = !state.drawerOpen;
      if (state.drawerOpen) closeMenus();
    } else {
      state.collapsed = !state.collapsed;
    }
    applyPanelState();
  }

  function closeDrawer() {
    if (!state.drawerOpen) return;
    state.drawerOpen = false;
    applyPanelState();
  }

  /* ---------- Tray selection ---------- */
  function setTrayChecked(id, on) {
    if (on) state.traySelected.add(id); else state.traySelected.delete(id);
    state.trayAnchor = id;
    refreshTraySelection();
  }

  function selectTray(id, { ctrl = false, shift = false } = {}) {
    const ids = state.entries.map((e) => e.id);
    if (shift && state.trayAnchor && state.trayAnchor !== id) {
      const i1 = ids.indexOf(state.trayAnchor);
      const i2 = ids.indexOf(id);
      if (i1 >= 0 && i2 >= 0) {
        const [a, b] = i1 < i2 ? [i1, i2] : [i2, i1];
        for (let i = a; i <= b; i++) state.traySelected.add(ids[i]);
      }
    } else if (ctrl) {
      if (state.traySelected.has(id)) state.traySelected.delete(id);
      else state.traySelected.add(id);
      state.trayAnchor = id;
    } else {
      state.traySelected.clear();
      state.traySelected.add(id);
      state.trayAnchor = id;
    }
    refreshTraySelection();
  }

  /* ---------- Demo helpers ---------- */
  async function demoConflict() {
    closeMenus();
    if (!CONNECTIONS.B.online) toggleOnline('B');
    let entry = state.entries.find((e) => e.name === 'README.md' && e.source === 'A');
    if (!entry) {
      entry = makeEntry({
        name: 'README.md',
        size: 4301,
        mtime: '2026-12-03 18:24',
        path: '/home/alice/project/README.md',
      }, 'A');
      entry.status = 'ready';
      entry.progress = 100;
      state.entries.unshift(entry);
      renderTransfer();
      save();
    } else if (entry.status === 'fetching' || entry.status === 'sending') {
      stopTimer(entry.id);
      entry.status = 'ready';
      entry.progress = 100;
      refreshCard(entry);
      save();
    }
    setActive('B');
    if (state.drawerOpen) closeDrawer();
    await sendEntries([entry.id], 'B', '/srv/app');
  }

  /* ---------- Event wiring ---------- */
  function bindEvents() {
    $('#conn-list').addEventListener('click', (e) => {
      const power = e.target.closest('[data-act="power"]');
      const row = e.target.closest('.conn-item');
      if (!row) return;
      if (power) {
        e.stopPropagation();
        toggleOnline(row.dataset.conn);
        return;
      }
      setActive(row.dataset.conn);
    });

    $('#local-entry').addEventListener('click', () => setActive('local'));

    for (const tab of $$('#tabbar .tab')) {
      tab.addEventListener('click', () => {
        if (tab.dataset.tab === 'files') return;
        toast('原型聚焦「文件中转站」，终端与端口转发页未实现', { type: 'info' });
      });
    }

    for (const btn of $$('[data-fake]')) {
      btn.addEventListener('click', () => {
        toast(`${btn.dataset.fake}在原型中不可用`, { type: 'info' });
      });
    }

    $('#btn-refresh').addEventListener('click', () => {
      renderTree();
      toast('目录已刷新（演示数据）', { type: 'info' });
    });

    $('#btn-add-tray').addEventListener('click', addSelectedSources);
    $('#btn-demo-local').addEventListener('click', () => $('#local-file-input').click());
    $('#btn-demo-conflict').addEventListener('click', () => { demoConflict(); });
    $('#btn-offline-connect').addEventListener('click', () => {
      if (state.active !== 'local') toggleOnline(state.active);
    });

    /* File tree interactions */
    const tree = $('#tree');
    tree.addEventListener('click', (e) => {
      const row = e.target.closest('.tree-row');
      if (!row) return;
      const act = e.target.closest('[data-act]');
      if (act && act.dataset.act === 'row-menu') {
        e.stopPropagation();
        openFileMenu(row.dataset.path, act);
        return;
      }
      if (e.target.closest('.row-check')) return;
      if (row.dataset.dir === '1') {
        const path = row.dataset.path;
        const set = state.expanded[state.active];
        if (set.has(path)) set.delete(path); else set.add(path);
        renderTree();
        return;
      }
      selectFileRow(row.dataset.path, {
        ctrl: e.ctrlKey || e.metaKey,
        shift: e.shiftKey,
      });
    });

    tree.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-act="file-check"]');
      if (!cb) return;
      const row = cb.closest('.tree-row');
      if (!row) return;
      if (cb.checked) state.selected.keys.add(row.dataset.path);
      else state.selected.keys.delete(row.dataset.path);
      state.selected.anchor = row.dataset.path;
      updateSelectionVisuals();
    });

    /* Transfer panel buttons */
    for (const id of ['#tp-add-local', '#tp-add-local-2', '#tp-add-local-3']) {
      const btn = $(id);
      if (btn) btn.addEventListener('click', () => $('#local-file-input').click());
    }
    $('#tp-settings').addEventListener('click', openSettings);
    $('#tp-collapse').addEventListener('click', togglePanel);
    $('#btn-transfer-toggle').addEventListener('click', togglePanel);
    $('#tp-clear').addEventListener('click', confirmClearModal);
    $('#drawer-scrim').addEventListener('click', closeDrawer);

    /* Transfer list interactions */
    const list = $('#tp-list');
    list.addEventListener('click', (e) => {
      const card = e.target.closest('.tp-card');
      if (!card) return;
      const entry = state.entries.find((x) => x.id === card.dataset.id);
      if (!entry) return;
      const act = e.target.closest('[data-act]');
      if (e.target.closest('.card-check')) return;
      if (act) {
        switch (act.dataset.act) {
          case 'card-menu': openEntryMenu(entry, act); return;
          case 'cancel-fetch': cancelFetch(entry.id); return;
          case 'retry': retryEntry(entry.id); return;
          case 'card-check': return;
          default: break;
        }
      }
      selectTray(entry.id, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey });
    });

    list.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-act="card-check"]');
      if (!cb) return;
      const card = cb.closest('.tp-card');
      if (!card) return;
      setTrayChecked(card.dataset.id, cb.checked);
    });

    list.addEventListener('keydown', (e) => {
      if (e.key !== ' ' && e.key !== 'Spacebar') return;
      const card = e.target.closest('.tp-card');
      if (!card || e.target.closest('button, input')) return;
      e.preventDefault();
      selectTray(card.dataset.id, { ctrl: true });
    });

    /* Local file input */
    $('#local-file-input').addEventListener('change', (e) => {
      const input = e.target;
      const files = Array.from(input.files || []);
      if (files.length) addSourceItems(localItemsFromFiles(files));
      input.value = '';
    });

    /* Global interactions */
    document.addEventListener('pointerdown', (e) => {
      const entryMenu = $('#entry-menu');
      const fileMenu = $('#file-menu');
      if ((!entryMenu.hidden || !fileMenu.hidden) && !e.target.closest('.popover')) {
        closeMenus();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('#modal-overlay').hidden) return; // the modal owns Escape
      if (!$('#entry-menu').hidden || !$('#file-menu').hidden) {
        closeMenus();
        return;
      }
      if (state.drawerOpen) closeDrawer();
    });

    document.addEventListener('dragover', (e) => {
      if (!$('#drag-badge').hidden || !$('#drop-label').hidden) {
        positionAffordances(e.clientX, e.clientY);
      }
    }, true);

    document.addEventListener('dragend', clearDragState);
    document.addEventListener('drop', () => {
      $('#drag-badge').hidden = true;
      hideDropLabel();
      for (const card of $$('.tp-card.dragging')) card.classList.remove('dragging');
      dragState.kind = null;
      dragState.count = 0;
    });

    window.addEventListener('resize', () => {
      closeMenus();
      applyPanelState();
    });
    window.addEventListener('scroll', closeMenus, true);

    bindDragAndDrop();
  }

  /* ---------- Boot ---------- */
  load();
  renderConnections();
  renderTabbar();
  renderTree();
  renderToolbarSelection();
  renderTransfer();
  applyPanelState();
  bindEvents();

  if (state.restored) {
    toast(`已恢复 ${state.entries.length} 个中转条目与设置`, {
      type: 'info',
      timeout: 3200,
    });
  }
})();