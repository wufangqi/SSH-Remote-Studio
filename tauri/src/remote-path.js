'use strict';
// Pure helpers that turn terminal text into remote POSIX paths: candidate
// extraction for the xterm link provider, OSC 7 parsing, resolution against a
// pane cwd/home and a tiny TTL stat cache. No DOM or window.api access, so the
// renderer unit tests can exercise every branch directly.
(function (global) {
  // Only these extensions make a bare token (no leading /, ~/, ./ or ../) a
  // candidate. Directories stay out; they are confirmed through stat on click.
  const EXTENSIONS = new Set([
    'md', 'markdown', 'mdown', 'mkd', 'mdx', 'txt', 'rst',
    'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties',
    'log', 'out', 'err', 'trace',
    'rs', 'js', 'cjs', 'mjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte',
    'py', 'ipynb', 'go', 'rb', 'php', 'java', 'kt', 'scala', 'cs',
    'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'swift', 'm', 'mm',
    'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'lua', 'pl', 'r',
    'sql', 'graphql', 'gql', 'proto', 'tf', 'hcl',
    'xml', 'html', 'htm', 'css', 'scss', 'sass', 'less',
    'csv', 'tsv', 'diff', 'patch', 'lock', 'service', 'socket', 'timer',
    'pem', 'key', 'crt', 'cer', 'pub', 'ppk', 'p12',
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif',
    'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', 'tar', '7z',
  ]);

  const CANDIDATE = /(^|[\s"'`(\[{<“‘（【《〈「『])((?:~\/|\.{1,2}\/|\/)[^\s"'`<>|“”‘’（）【】《》〈〉「」『』，。；：！？、]+|[^\s"'`<>|/\\“”‘’（）【】《》〈〉「」『』，。；：！？、]+(?:\/[^\s"'`<>|/\\“”‘’（）【】《》〈〉「」『』，。；：！？、]+)*\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?)?)/g;
  const LEADING = /^[(\[{<"'`“‘（【《〈「『]+/;
  const TRAILING = /[.,;:!?)\]}>"'`”’）】》〉」』，。；：！？、]+$/;
  const LINE_SUFFIX = /:(\d+)(?::(\d+))?$/;
  const CONTROL = /[\u0000-\u001f\u007f]/;

  const extensionOf = (raw) => {
    const name = String(raw || '').split('/').pop() || '';
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  };

  // Collapse duplicate slashes and dot segments while keeping POSIX roots.
  // Returns null for values that cannot be a remote absolute path.
  function normalize(raw) {
    let value = String(raw == null ? '' : raw).trim();
    if (!value || value.indexOf('\0') !== -1) return null;
    if (CONTROL.test(value)) return null;
    value = value.replace(/\/{2,}/g, '/');
    if (!value.startsWith('/')) return null;
    const out = [];
    for (const segment of value.split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') out.pop();
      else out.push(segment);
    }
    return '/' + out.join('/');
  }

  const looksLikeUrl = (raw) => {
    const value = String(raw || '');
    if (!value) return true;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true;
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !value.startsWith('/')) return true;
    if (/^www\./i.test(value)) return true;
    // E-mail addresses and scp-style git@host:path are not remote files.
    if (value.indexOf('@') !== -1) return true;
    return false;
  };

  // Strip wrapping punctuation and an optional :line[:column] suffix. The
  // returned offsets stay relative to the caller's token start.
  function cleanToken(raw) {
    let value = String(raw || '');
    value = value.replace(LEADING, '');
    value = value.replace(TRAILING, '');
    let line = null;
    let column = null;
    const suffix = LINE_SUFFIX.exec(value);
    if (suffix) {
      line = Number(suffix[1]);
      column = suffix[2] ? Number(suffix[2]) : null;
      value = value.slice(0, suffix.index).replace(TRAILING, '');
    }
    return { text: value, line, column };
  }

  function isCandidate(text) {
    if (!text || text.length < 2) return false;
    if (text === '/' || text === '~') return false;
    if (looksLikeUrl(text)) return false;
    if (text.startsWith('//')) return false;
    if (CONTROL.test(text)) return false;
    if (text.startsWith('/') || text.startsWith('~/') || text.startsWith('./') || text.startsWith('../')) return true;
    if (text.indexOf('/') !== -1) return EXTENSIONS.has(extensionOf(text));
    return EXTENSIONS.has(extensionOf(text));
  }

  // Scan one rendered terminal line. Offsets are 0-based code-unit positions,
  // which the caller converts to xterm's 1-based cell coordinates.
  function extract(text) {
    const input = String(text == null ? '' : text);
    const hits = [];
    let match;
    CANDIDATE.lastIndex = 0;
    while ((match = CANDIDATE.exec(input)) !== null) {
      const prefix = match[1] || '';
      const rawToken = match[2];
      const tokenStart = match.index + prefix.length;
      const leadLen = rawToken.length - rawToken.replace(LEADING, '').length;
      const start = tokenStart + leadLen;
      const prev = tokenStart > 0 ? input.charAt(tokenStart - 1) : '';
      // A token glued to a Windows separator or the second slash of a URL is
      // not a remote POSIX path.
      if (prev === '\\' || prev === '/') continue;
      const cleaned = cleanToken(rawToken);
      if (!isCandidate(cleaned.text)) continue;
      hits.push({
        text: cleaned.text,
        index: start,
        end: start + cleaned.text.length,
        dir: cleaned.text.endsWith('/'),
        line: cleaned.line,
        column: cleaned.column,
      });
    }
    return hits;
  }

  // Local-terminal link candidates. This is deliberately separate from
  // extract(): SSH terminals must keep ignoring Windows drive paths, while a
  // local PowerShell pane needs them. POSIX/relative tokens reuse the remote
  // scanner; Windows drive tokens are added on top.
  const WINDOWS_CANDIDATE = /(^|[\s"'`(\[{<“‘（【《〈「『])((?:[A-Za-z]:[\\/]|\.{1,2}[\\/])[^\s"'`<>|“”‘’（）【】《》〈〉「」『』，。；：！？、]*)/g;

  function extractLocal(text) {
    const input = String(text == null ? '' : text);
    const hits = extract(input);
    const seen = new Set(hits.map((hit) => hit.index));
    let match;
    WINDOWS_CANDIDATE.lastIndex = 0;
    while ((match = WINDOWS_CANDIDATE.exec(input)) !== null) {
      const prefix = match[1] || '';
      const rawToken = match[2];
      const leadLen = rawToken.length - rawToken.replace(LEADING, '').length;
      const start = match.index + prefix.length + leadLen;
      const cleaned = cleanToken(rawToken);
      if (!cleaned.text || seen.has(start)) continue;
      // A second slash/backslash is a UNC or device path, not a local file.
      if (/^[\\/]{2}/.test(cleaned.text)) continue;
      if (CONTROL.test(cleaned.text)) continue;
      seen.add(start);
      hits.push({
        text: cleaned.text,
        index: start,
        end: start + cleaned.text.length,
        dir: /[\\/]$/.test(cleaned.text),
        line: cleaned.line,
        column: cleaned.column,
      });
    }
    hits.sort((left, right) => left.index - right.index);
    return hits;
  }

  // Resolve a local candidate to the backend's virtual POSIX path.
  function resolveLocal(candidate, options = {}) {
    let value = String(candidate == null ? '' : candidate).trim();
    if (!value) return null;
    if (value.startsWith('\\\\')) return null; // UNC / verbatim device
    const windows = options.windows === true;
    if (windows) value = value.replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(value)) return normalize('/' + value);
    if (value === '~' || value.startsWith('~/')) {
      const home = options.home;
      if (!home) return null;
      value = value === '~' ? home : String(home).replace(/\/+$/, '') + value.slice(1);
      return normalize(value);
    }
    if (value.startsWith('/')) return normalize(value);
    const base = options.cwd || options.home;
    if (!base) return null;
    return normalize(String(base).replace(/\/+$/, '') + '/' + value);
  }

  // OSC 7 payload: file://<host><absolute-path>. The host is intentionally
  // loose (empty/localhost/profile/short names); the same SSH session owns the
  // path, so the host never rejects the update.
  function parseOsc7(data) {
    const raw = String(data == null ? '' : data).replace(/[\u0007\u001b]/g, '').trim();
    const match = /^file:\/\/([^/]*)(\/.*)$/.exec(raw);
    if (!match) return null;
    let host = match[1];
    let path = match[2];
    try { host = decodeURIComponent(host); } catch { /* keep raw host */ }
    try { path = decodeURIComponent(path); } catch { /* keep raw path */ }
    if (!path.startsWith('/')) return null;
    const normalized = normalize(path);
    if (!normalized) return null;
    return { host, path: normalized };
  }

  // Resolve a candidate against the pane's remote cwd and home directory.
  function resolve(candidate, options = {}) {
    let value = String(candidate == null ? '' : candidate).trim();
    if (!value) return null;
    if (value === '~' || value.startsWith('~/')) {
      const home = options.home;
      if (!home) return null;
      value = value === '~' ? home : String(home).replace(/\/+$/, '') + value.slice(1);
    } else if (!value.startsWith('/')) {
      const cwd = options.cwd;
      if (!cwd) return null;
      value = String(cwd).replace(/\/+$/, '') + '/' + value;
    }
    return normalize(value);
  }

  // TTL cache for fs.stat results. A click on a stale entry re-stats.
  function createStatCache(options = {}) {
    const ttl = Number.isFinite(options.ttl) ? options.ttl : 5000;
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const entries = new Map();
    return {
      get(path) {
        const hit = entries.get(path);
        if (!hit) return null;
        if (now() - hit.at > ttl) {
          entries.delete(path);
          return null;
        }
        return hit.value;
      },
      set(path, value) {
        entries.set(path, { value, at: now() });
        return value;
      },
      delete(path) { entries.delete(path); },
      clear() { entries.clear(); },
      get size() { return entries.size; },
    };
  }

  const api = {
    normalize, extract, extractLocal, parseOsc7, resolve, resolveLocal, createStatCache,
    extensions: EXTENSIONS,
  };
  if (global) global.RemotePath = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : null);