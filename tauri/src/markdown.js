'use strict';
// Small, dependency-free and HTML-escaping Markdown renderer. Raw HTML is
// intentionally not supported: the renderer must never execute markup coming
// from a remote file. Images keep their source in data-md-src so the file
// layer can resolve relative paths over SFTP and inject a data URL.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AppMarkdown = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const escapeHtml = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  // \u0001 is the hard-break marker used between paragraph lines. It must never
  // surface as a control character inside visible text or an attribute (link
  // labels, image alt/title, inline code), so those contexts fold it to a
  // space; the marker itself is turned into <br> only at the paragraph level.
  const plainInline = (s) => String(s == null ? '' : s).replace(/\u0001/g, ' ');

  function safeImageSrc(raw) {
    const src = String(raw || '').trim().replace(/^<|>$/g, '');
    if (!src) return null;
    if (/^(https?:|data:image\/(?:png|jpe?g|gif|webp|svg\+xml|bmp|x-icon|avif);base64,)/i.test(src)) return src;
    // Windows drive paths (C:/foo, C:\foo) are file paths, not URL schemes.
    // Local preview resolves them; SSH still rejects them at read time.
    if (/^[a-z]:[\\/]/i.test(src)) return src;
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
    return src;
  }

  // Link targets are split into four outcomes. External http(s)/mailto keep the
  // existing new-window treatment; "#id" becomes an in-page anchor; everything
  // without a scheme is handed to the file layer as a relative path (the click
  // handler resolves it through resolveRemoteImage). Any other scheme is not a
  // link at all: javascript:/data:/vbscript:/file: degrade to plain text.
  // A Windows drive path is a path, not a scheme, so it is checked first.
  function classifyLink(raw) {
    const target = String(raw || '').trim().replace(/^<|>$/g, '');
    if (!target) return null;
    if (target.startsWith('#')) return target.length > 1 ? { kind: 'inpage', href: target } : null;
    if (/^[a-z]:[\\/]/i.test(target)) return { kind: 'file', target };
    if (/^(https?:|mailto:)/i.test(target)) return { kind: 'external', href: target };
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
    // Protocol-relative URLs have no local file meaning here.
    if (target.startsWith('//')) return null;
    return { kind: 'file', target };
  }

  // A hard line break is stashed as \u0001 until the inline pass is done: the
  // escape step must not turn it into text, and emphasis patterns exclude it so
  // no emphasis span can swallow a break.
  const HARD_BREAK = '\u0001';
  const CLOSER_OPEN = { ')': '(', ']': '[', '}': '{' };

  const AUTOLINK_MAX = 2048;

  // Trailing punctuation belongs to the sentence, not the URL. A closing
  // bracket stays only while it balances one opened inside the URL, so
  // https://en.wikipedia.org/wiki/Foo_(bar) keeps its ")". CJK/full-width
  // punctuation (，。、；：！？（）【】《》「」『』“”‘’…) is also cut here and
  // left in the surrounding text; CJK letters themselves stay URL content.
  // Bracket counts are gathered once up front: trimming a closer only
  // decrements its counter, so a pathological "url" + 50k ")" stays linear.
  function trimAutolink(raw) {
    let url = raw;
    const counts = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 };
    for (let i = 0; i < url.length; i++) {
      const ch = url[i];
      if (Object.prototype.hasOwnProperty.call(counts, ch)) counts[ch]++;
    }
    for (;;) {
      const last = url.slice(-1);
      if (!last) return url;
      if (/[.,;:!?'"，。、；：！？（）【】《》「」『』“”‘’…]/.test(last)) { url = url.slice(0, -1); continue; }
      const open = CLOSER_OPEN[last];
      if (open) {
        if (counts[last] > counts[open]) {
          url = url.slice(0, -1);
          counts[last]--;
          continue;
        }
        return url;
      }
      return url;
    }
  }

  // Bare http(s)/www links. Called after code, images and markdown links have
  // been stashed, so a fence or an existing [label](url) is never linked twice.
  // Only http(s)/www are matched, so a dangerous scheme in plain text stays
  // text. A candidate longer than AUTOLINK_MAX is left as plain text: no link
  // is worth a pathological long token, and the cap keeps the scan bounded.
  //
  // The URL body stops at CJK/full-width sentence punctuation, so a trailing
  // "，即可查看" or "（说明）" stays prose. CJK letters are not excluded:
  // https://zh.wikipedia.org/wiki/中文 remains a single URL. A URL may start
  // after CJK text or full-width punctuation (见https://…、链接：https://…),
  // and after the hard-break marker, so a URL at the beginning of the next
  // paragraph line still links. ASCII letters are never a boundary.
  function autolink(s, put) {
    return s.replace(/(^|[\s(<\[{'"“‘（【《「『，。、；：！？）】》」』”’\u0001\u3400-\u4dbf\u4e00-\u9fff])((?:https?:\/\/|www\.)[^\s<>"'\u0000\u0001，。、；：！？（）【】《》「」『』“”‘’…]+)/gi, (m, lead, raw) => {
      if (raw.length > AUTOLINK_MAX) return m;
      const url = trimAutolink(raw);
      if (!url) return m;
      const tail = raw.slice(url.length);
      const href = /^www\./i.test(url) ? `http://${url}` : url;
      return lead + put(`<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${escapeHtml(url)}</a>`) + tail;
    });
  }

  // Visible text of a heading, used only to build the anchor slug: inline
  // markup collapses to what the reader sees. The heading body itself still
  // goes through inline(), so nothing here reaches the DOM unescaped.
  function plainText(s) {
    return String(s == null ? '' : s)
      .replace(/`([^`\n]*)`/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<\/?[a-zA-Z][^>]*>/g, '')
      .replace(/(\*\*|__|~~|[*_])/g, '');
  }

  // GitHub-like slug: lowercase, whitespace -> '-', letters/numbers/CJK and
  // -/_ kept. Repeated headings get -1, -2, ... so every id stays unique.
  function slug(text, used) {
    let base = plainText(text).trim().toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^\p{L}\p{N}_-]+/gu, '')
      .replace(/^-+|-+$/g, '');
    if (!base) base = 'section';
    if (!used) return base;
    // Claim the first free id, checking generated candidates against every id
    // already used: an explicit "Setup 1" must not be shadowed by the suffix
    // handed to a later "Setup" heading.
    if (!used.has(base)) { used.add(base); return base; }
    let n = 1;
    while (used.has(`${base}-${n}`)) n++;
    const id = `${base}-${n}`;
    used.add(id);
    return id;
  }

  function inline(text) {
    const stash = [];
    const put = (html) => {
      stash.push(html);
      return `\u0000X${stash.length - 1}\u0000`;
    };

    let s = String(text == null ? '' : text).replace(/\u0000/g, '');
    s = s.replace(/`([^`\n]+)`/g, (m, code) => put(`<code>${escapeHtml(plainInline(code))}</code>`));

    // Images before links so "![alt](src)" is not consumed as a link.
    s = s.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+["']([^"']*)["'])?\s*\)/g, (m, alt, src, title) => {
      const safe = safeImageSrc(src);
      if (!safe) return escapeHtml(plainInline(alt));
      const t = title ? ` title="${escapeHtml(plainInline(title))}"` : '';
      return put(`<img class="md-img" data-md-src="${escapeHtml(safe)}" alt="${escapeHtml(plainInline(alt))}" data-i18n-aria="md.imageZoom"${t}>`);
    });
    s = s.replace(/\[([^\]]+)\]\(\s*([^)\s]+)(?:\s+["']([^"']*)["'])?\s*\)/g, (m, label, href, title) => {
      const link = classifyLink(href);
      if (!link) return escapeHtml(plainInline(label));
      const labelHtml = escapeHtml(plainInline(label));
      if (link.kind === 'inpage') {
        const t = title ? ` title="${escapeHtml(plainInline(title))}"` : '';
        return put(`<a class="md-inpage-link" href="${escapeHtml(link.href)}"${t}>${labelHtml}</a>`);
      }
      if (link.kind === 'file') {
        // No href: the file layer resolves the target against the document's
        // directory and opens it in-site. tabindex keeps it reachable from the
        // keyboard; the preview key handler mirrors the click.
        const tip = escapeHtml(plainInline(title || link.target));
        return put(`<a class="md-file-link" data-md-href="${escapeHtml(link.target)}" title="${tip}" tabindex="0" role="link">${labelHtml}</a>`);
      }
      const t = title ? ` title="${escapeHtml(plainInline(title))}"` : '';
      return put(`<a href="${escapeHtml(link.href)}" target="_blank" rel="noreferrer noopener"${t}>${labelHtml}</a>`);
    });

    s = autolink(s, put);

    s = escapeHtml(s);
    s = s
      .replace(/\*\*([^*\n\u0001]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_\n\u0001]+)__/g, '<strong>$1</strong>')
      .replace(/~~([^~\n\u0001]+)~~/g, '<del>$1</del>')
      .replace(/(^|[^\w])\*([^*\n\u0001]+)\*/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_([^_\n\u0001]+)_/g, '$1<em>$2</em>')
      .replace(/\u0001/g, '<br>');

    return s.replace(/\u0000X(\d+)\u0000/g, (m, i) => stash[Number(i)] || '');
  }

  const LIST_RE = /^\s*([-*+]|\d+\.)\s+(.*)$/;
  const FENCE_RE = /^\s*(```|~~~)\s*([\w+-]*)\s*$/;
  const HEADING_RE = /^(#{1,6})\s+(.*)$/;
  const HR_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
  const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
  const FRONTMATTER_FENCE_RE = /^(?:---|\.\.\.)\s*$/;

  // Leading tabs count as four spaces. Nested levels are defined by "deeper
  // than the parent item", not by a fixed step, so two- and four-space files
  // both nest the way their author meant.
  function indentWidth(line) {
    let width = 0;
    for (const ch of String(line == null ? '' : line)) {
      if (ch === ' ') width += 1;
      else if (ch === '\t') width += 4;
      else break;
    }
    return width;
  }

  const isOrderedMarker = (marker) => /^\d+\.$/.test(marker);

  // Item continuation lines (indented prose under a bullet) are deliberately
  // out of scope: only lines that start with a list marker become part of the
  // list. A blank line ends the list, a non-list line is left to the normal
  // block rules, and a marker-type change at the same indent closes the list
  // so the caller starts an adjacent one.
  function listAt(lines, start) {
    const base = indentWidth(lines[start]);
    const ordered = isOrderedMarker(lines[start].match(LIST_RE)[1]);
    const tag = ordered ? 'ol' : 'ul';
    let html = `<${tag}>`;
    let i = start;
    while (i < lines.length) {
      if (!lines[i].trim()) break;
      const m = lines[i].match(LIST_RE);
      if (!m) break;
      const indent = indentWidth(lines[i]);
      if (indent !== base) break; // dedent ends this level; deeper is consumed with its item
      if (isOrderedMarker(m[1]) !== ordered) break;
      i++;
      let content = m[2];
      const children = [];
      while (i < lines.length && lines[i].trim() && LIST_RE.test(lines[i])
        && indentWidth(lines[i]) > base) {
        children.push(lines[i]);
        i++;
      }
      const task = content.match(/^\[([ xX])\]\s+(.*)$/);
      let inner;
      if (task) {
        inner = `<input type="checkbox" disabled${task[1].toLowerCase() === 'x' ? ' checked' : ''}> ${inline(task[2])}`;
      } else {
        inner = inline(content);
      }
      if (children.length) inner += renderListSequence(children);
      html += `<li>${inner}</li>`;
    }
    return { html: `${html}</${tag}>`, next: i };
  }

  function renderListSequence(lines) {
    let html = '';
    let i = 0;
    while (i < lines.length) {
      if (!lines[i].trim() || !LIST_RE.test(lines[i])) break;
      const part = listAt(lines, i);
      if (part.next <= i) break; // defensive: never loop on an unconsumed line
      html += part.html;
      i = part.next;
    }
    return html;
  }

  // Frontmatter is only recognised at the very top of the document and only
  // when a closing fence appears within the next 100 lines. Otherwise the
  // leading --- stays an ordinary <hr> and nothing changes.
  function frontmatterHtml(rows) {
    let html = '<div class="md-frontmatter">';
    for (const line of rows) {
      if (!line.trim()) continue;
      const colon = line.indexOf(':');
      if (colon < 0) {
        html += `<div class="md-fm-row"><span class="md-fm-val md-fm-wide">${escapeHtml(line)}</span></div>`;
        continue;
      }
      const key = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      html += `<div class="md-fm-row"><span class="md-fm-key">${escapeHtml(key)}</span>`
        + `<span class="md-fm-val">${escapeHtml(value)}</span></div>`;
    }
    return `${html}</div>`;
  }

  function splitFrontmatter(lines) {
    if (!/^---\s*$/.test(lines[0] || '')) return null;
    const limit = Math.min(lines.length, 101);
    let fence = null;
    for (let i = 1; i < limit; i++) {
      const fenced = lines[i].match(FENCE_RE);
      if (fence) {
        // A ---/... inside an open fence is code, not the closing delimiter.
        if (fenced && fenced[1] === fence && !fenced[2]) fence = null;
        continue;
      }
      if (fenced) { fence = fenced[1]; continue; }
      if (!FRONTMATTER_FENCE_RE.test(lines[i])) continue;
      const rows = lines.slice(1, i);
      // Only a real key/value block qualifies: prose wrapped in --- or an
      // empty block must keep the ordinary <hr>/paragraph rendering.
      const hasContent = rows.some((row) => row.trim());
      const hasKey = rows.some((row) => /^[A-Za-z0-9_.-]+\s*:/.test(row.trim()));
      if (!hasContent || !hasKey) return null;
      return { rows, body: lines.slice(i + 1) };
    }
    return null;
  }

  // A paragraph line ending in two spaces or a single backslash renders a
  // <br>; a plain single newline still joins with a space, preserving the
  // existing paragraph semantics. The marker never reaches escapeHtml.
  function paragraphText(lines) {
    let out = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === lines.length - 1) { out += line; break; }
      const trailing = /(\\+)$/.exec(line);
      if (trailing && trailing[1].length % 2 === 1) {
        out += `${line.slice(0, -1)}${HARD_BREAK}`;
        continue;
      }
      const spaces = / {2,}$/.exec(line);
      if (spaces) { out += `${line.slice(0, spaces.index)}${HARD_BREAK}`; continue; }
      out += `${line} `;
    }
    return out;
  }

  function isBlockStart(line, next) {
    if (!line || !line.trim()) return true;
    if (FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line)) return true;
    if (/^\s*>\s?/.test(line) || LIST_RE.test(line)) return true;
    if (line.includes('|') && next && TABLE_SEP_RE.test(next)) return true;
    return false;
  }

  // ':' at one/both ends of a separator cell selects the column alignment.
  function colAlign(sep) {
    const s = String(sep || '').trim();
    const left = s.startsWith(':');
    const right = s.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  }

  const splitRow = (line) => String(line == null ? '' : line).trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

  function tableHtml(lines) {
    const head = splitRow(lines[0]);
    const align = splitRow(lines[1]).map(colAlign);
    const at = (i) => ` class="ta-${align[i] || 'left'}"`;
    // Wrapped in a scroller: a wide table must never widen the pane or clip.
    let html = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
    for (let i = 0; i < head.length; i++) html += `<th${at(i)}>${inline(head[i])}</th>`;
    html += '</tr></thead><tbody>';
    for (const row of lines.slice(2).map(splitRow)) {
      html += '<tr>';
      for (let i = 0; i < head.length; i++) html += `<td${at(i)}>${inline(row[i] || '')}</td>`;
      html += '</tr>';
    }
    return html + '</tbody></table></div>';
  }

  // The copy button carries no data itself: files.js reads the sibling
  // <pre><code> textContent. That keeps remote content out of attributes and
  // out of inline handlers (CSP script-src 'self' blocks the latter anyway).
  // Mermaid stays escaped text until the preview layer draws it. The source
  // never becomes markup here, so a remote diagram cannot carry a handler.
  function mermaidHtml(text) {
    return `<div class="md-code md-mermaid">`
      + `<div class="md-code-head"><span class="md-code-lang">mermaid</span>`
      + `<button type="button" class="md-code-copy" data-md-copy data-i18n-title="md.copy" data-i18n-aria="md.copy">`
      + `<svg class="ic" aria-hidden="true"><use href="#i-copy"></use></svg>`
      + `<span data-i18n="md.copy"></span></button></div>`
      + `<pre class="md-mermaid-src"><code class="language-mermaid">${escapeHtml(text)}</code></pre>`
      + `<div class="md-mermaid-view" hidden></div>`
      + `<p class="md-mermaid-error" hidden></p></div>`;
  }

  function codeHtml(text, lang) {
    if (String(lang || '').toLowerCase() === 'mermaid') return mermaidHtml(text);
    const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
    // The optional highlighter reads the fence label from here, so it never
    // has to guess the language from the code text. No label, no attribute:
    // plain blocks stay plain.
    const langAttr = lang ? ` data-md-lang="${escapeHtml(lang)}"` : '';
    const label = lang ? escapeHtml(lang) : 'text';
    return `<div class="md-code">`
      + `<div class="md-code-head"><span class="md-code-lang">${label}</span>`
      + `<button type="button" class="md-code-copy" data-md-copy data-i18n-title="md.copy" data-i18n-aria="md.copy">`
      + `<svg class="ic" aria-hidden="true"><use href="#i-copy"></use></svg>`
      + `<span data-i18n="md.copy"></span></button></div>`
      + `<pre><code${cls}${langAttr}>${escapeHtml(text)}</code></pre></div>`;
  }

  function renderBlocks(text, ctx) {
    // Drop the renderer's own control markers from file content so a document
    // cannot smuggle a hard break marker in as literal text.
    const lines = String(text == null ? '' : text).replace(/[\u0000\u0001]/g, '').replace(/\r\n?/g, '\n').split('\n');
    let html = '';
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }

      const fence = line.match(FENCE_RE);
      if (fence) {
        const marker = fence[1];
        const lang = fence[2];
        const buf = [];
        i++;
        while (i < lines.length && !new RegExp(`^\\s*${marker}\\s*$`).test(lines[i])) buf.push(lines[i++]);
        if (i < lines.length) i++;
        html += codeHtml(buf.join('\n'), lang);
        continue;
      }

      const heading = line.match(HEADING_RE);
      if (heading) {
        const level = heading[1].length;
        const id = escapeHtml(slug(heading[2], ctx));
        html += `<h${level} id="${id}">${inline(heading[2])}`
          + `<a class="md-anchor" href="#${id}" tabindex="-1" aria-hidden="true">#</a></h${level}>`;
        i++;
        continue;
      }
      if (HR_RE.test(line)) { html += '<hr>'; i++; continue; }

      if (/^\s*>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        html += `<blockquote>${renderBlocks(buf.join('\n'), ctx)}</blockquote>`;
        continue;
      }

      if (LIST_RE.test(line)) {
        const list = listAt(lines, i);
        html += list.html;
        i = list.next;
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
        const buf = [lines[i++], lines[i++]];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) buf.push(lines[i++]);
        html += tableHtml(buf);
        continue;
      }

      const para = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i], lines[i + 1])) {
        para.push(lines[i++]);
      }
      html += `<p>${inline(paragraphText(para))}</p>`;
    }
    return html;
  }

  // Public entry: one id registry per rendered document. A frontmatter card
  // is outside the slug registry, so it can never shadow a heading id.
  function render(text) {
    const source = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    const fm = splitFrontmatter(source.split('\n'));
    if (!fm) return renderBlocks(source, new Set());
    return frontmatterHtml(fm.rows) + renderBlocks(fm.body.join('\n'), new Set());
  }

  return { render, escapeHtml };
});
