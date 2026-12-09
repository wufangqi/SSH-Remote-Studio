'use strict';
// ArkWeb returns null for localStorage under the Tauri custom scheme, and
// some builds throw on access. A working store is left untouched; otherwise a
// memory shim keeps the UI bootable and mirrors writes into the Rust settings
// store so theme/language/layout survive a restart.
(function () {
  const probe = '__srs_local_probe__';
  function usable(store) {
    if (!store) return false;
    try {
      store.setItem(probe, '1');
      store.removeItem(probe);
      return true;
    } catch { return false; }
  }

  let current = null;
  try { current = window.localStorage; } catch { current = null; }
  if (usable(current)) return;

  const data = Object.create(null);
  const shim = {
    getItem(key) {
      const name = String(key);
      return Object.prototype.hasOwnProperty.call(data, name) ? data[name] : null;
    },
    setItem(key, value) {
      const name = String(key);
      data[name] = String(value);
      if (!window.__srsLocalMirror) return;
      const api = window.api;
      if (!api || !api.settings) return;
      try {
        const result = api.settings.set('ui.local.' + name, data[name]);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* the in-memory value still works for this run */ }
    },
    removeItem(key) { delete data[String(key)]; },
    clear() {
      for (const key of Object.keys(data)) delete data[key];
    },
    key(index) {
      const keys = Object.keys(data);
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
  };
  Object.defineProperty(shim, 'length', {
    get() { return Object.keys(data).length; },
  });
  try {
    Object.defineProperty(window, 'localStorage', { configurable: true, get() { return shim; } });
  } catch {
    try { window.localStorage = shim; } catch { /* leave the broken object alone */ }
  }
  window.__srsLocalStoreShim = true;
  window.__srsLocalMirror = true;
})();