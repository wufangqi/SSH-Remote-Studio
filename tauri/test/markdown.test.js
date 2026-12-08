'use strict';
// Renderer contract for the dependency-free Markdown renderer. These checks
// cover the reading-layer features added in the file-preview program (nested
// lists, bare-URL links, hard breaks, frontmatter and in-site relative links)
// plus the safety baseline: file content is always escaped, and only the
// approved link shapes become anchors.

const test = require('node:test');
const assert = require('node:assert/strict');

const md = require('../src/markdown.js');
const render = (text) => md.render(text);

test('markdown: raw HTML and script tags are escaped, never executed', () => {
  const html = render('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('markdown: image sources stay in data-md-src for the file layer', () => {
  const html = render('![alt](img/a.png)');
  assert.match(html, /<img class="md-img" data-md-src="img\/a\.png" alt="alt"/);
  assert.match(html, /data-i18n-aria="md.imageZoom"/);
  assert.doesNotMatch(render('![x](javascript:alert)'), /<img/);
});

test('markdown: external links keep the new-window contract', () => {
  const html = render('[site](https://example.com "Title")');
  assert.equal(html, '<p><a href="https://example.com" target="_blank" rel="noreferrer noopener" title="Title">site</a></p>');
});

test('markdown: heading slugs dedupe repeated headings', () => {
  const html = render('# Hello World\n\n## Hello World\n\n## Hello World');
  assert.match(html, /<h1 id="hello-world">/);
  assert.match(html, /<h2 id="hello-world-1">/);
  assert.match(html, /<h2 id="hello-world-2">/);
});

test('markdown: frontmatter does not join the heading slug registry', () => {
  const html = render('---\ntitle: Hello World\n---\n# Hello World\n\n## Hello World');
  // The card's "Hello World" must not claim a slug; the body heading keeps the
  // bare id and its sibling takes the -1 suffix.
  assert.match(html, /<h1 id="hello-world">/);
  assert.match(html, /<h2 id="hello-world-1">/);
});

test('markdown: tables render with alignment classes inside a scroller', () => {
  const html = render('| a | b |\n| :--- | ---: |\n| 1 | 2 |');
  assert.match(html, /<div class="md-table-wrap"><table class="md-table">/);
  assert.match(html, /<th class="ta-left">a<\/th><th class="ta-right">b<\/th>/);
  assert.match(html, /<td class="ta-left">1<\/td><td class="ta-right">2<\/td>/);
});

test('markdown: fenced code is escaped and labelled, mermaid opts into its view', () => {
  const code = render('```js\nconst x = "<b>";\n```');
  assert.match(code, /class="language-js"/);
  assert.match(code, /const x = &quot;&lt;b&gt;&quot;/);
  assert.doesNotMatch(code, /<b>/);

  const mermaid = render('```mermaid\ngraph TD; A-->B\n```');
  assert.match(mermaid, /class="md-code md-mermaid"/);
  assert.match(mermaid, /<code class="language-mermaid">graph TD; A--&gt;B<\/code>/);
});

test('markdown: fenced code exposes its fence label for the optional highlighter', () => {
  const known = render('```js\nconst x = "<b>";\n```');
  assert.match(known, /<code class="language-js" data-md-lang="js">const x = &quot;&lt;b&gt;&quot;;<\/code>/);
  // The label, copy button and escaping are the same as before; only the
  // attribute was added.
  assert.match(known, /<span class="md-code-lang">js<\/span>/);
  assert.match(known, /class="md-code-copy"/);
  assert.match(known, /data-i18n-title="md.copy"/);

  const unknown = render('```foobar\nx\n```');
  assert.match(unknown, /<code class="language-foobar" data-md-lang="foobar">x<\/code>/);

  const plus = render('```c++\nint x;\n```');
  assert.match(plus, /<code class="language-c\+\+" data-md-lang="c\+\+">int x;<\/code>/);
});

test('markdown: plain and mermaid fences carry no highlight label', () => {
  const plain = render('```\nplain text\n```');
  assert.doesNotMatch(plain, /data-md-lang/);
  assert.match(plain, /<pre><code>plain text<\/code><\/pre>/);
  assert.match(plain, /<span class="md-code-lang">text<\/span>/);

  const mermaid = render('```mermaid\ngraph TD; A-->B\n```');
  assert.doesNotMatch(mermaid, /data-md-lang/);
  assert.match(mermaid, /<pre class="md-mermaid-src"><code class="language-mermaid">/);
});

test('markdown: blockquotes recurse through the normal block rules', () => {
  const html = render('> quoted **text**');
  assert.equal(html, '<blockquote><p>quoted <strong>text</strong></p></blockquote>');
  assert.equal(render('> a  \n> b'), '<blockquote><p>a<br>b</p></blockquote>');
});

test('markdown: task items keep the disabled checkbox markup', () => {
  const html = render('- [x] done\n- [ ] todo');
  assert.match(html, /<li><input type="checkbox" disabled checked> done<\/li>/);
  assert.match(html, /<li><input type="checkbox" disabled> todo<\/li>/);
});

test('markdown: three list levels nest with ul/ol mixed', () => {
  const html = render('- a\n  1. b\n     - c\n  2. d\n- e');
  assert.equal(html,
    '<ul><li>a<ol><li>b<ul><li>c</li></ul></li><li>d</li></ol></li><li>e</li></ul>');
});

test('markdown: tabs and uneven indents define the nested level', () => {
  const html = render('- a\n\t- b\n\t   - c');
  assert.equal(html, '<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul>');
});

test('markdown: a marker-type change at the same indent splits the list', () => {
  const html = render('- a\n1. b\n2. c\n- d');
  assert.equal(html, '<ul><li>a</li></ul><ol><li>b</li><li>c</li></ol><ul><li>d</li></ul>');
});

test('markdown: nested task items keep checkbox state and nesting', () => {
  const html = render('- [x] parent\n  - [ ] child');
  assert.equal(html,
    '<ul><li><input type="checkbox" disabled checked> parent<ul><li><input type="checkbox" disabled> child</li></ul></li></ul>');
});

test('markdown: a blank line ends the list', () => {
  const html = render('- a\n\nb');
  assert.equal(html, '<ul><li>a</li></ul><p>b</p>');
});

test('markdown: bare http, https and www URLs become external links', () => {
  const http = render('see https://example.com/a?b=1 now');
  assert.match(http, /<a href="https:\/\/example\.com\/a\?b=1" target="_blank" rel="noreferrer noopener">https:\/\/example\.com\/a\?b=1<\/a>/);

  const www = render('visit www.example.com');
  assert.match(www, /<a href="http:\/\/www\.example\.com" target="_blank" rel="noreferrer noopener">www\.example\.com<\/a>/);

  const plain = render('http://example.com');
  assert.match(plain, /<a href="http:\/\/example\.com"/);
});

test('markdown: trailing punctuation stays outside the autolink', () => {
  for (const p of ['.', ',', ';', ':', '!', '?']) {
    const html = render(`see https://example.com${p} next`);
    assert.match(html, /<a href="https:\/\/example\.com"[^>]*>https:\/\/example\.com<\/a>/,
      `link is closed before ${p}`);
    assert.match(html, new RegExp(`</a>\\${p} next`), `${p} stays in the sentence`);
  }
  const quoted = render('"https://example.com"');
  assert.match(quoted, /&quot;<a href="https:\/\/example\.com"[^>]*>https:\/\/example\.com<\/a>&quot;/);
});

test('markdown: full-width comma and period end the autolink', () => {
  assert.equal(
    render('访问 https://example.com，即可查看'),
    '<p>访问 <a href="https://example.com" target="_blank" rel="noreferrer noopener">https://example.com</a>，即可查看</p>');
  assert.equal(
    render('访问 www.example.com。下一句'),
    '<p>访问 <a href="http://www.example.com" target="_blank" rel="noreferrer noopener">www.example.com</a>。下一句</p>');
});

test('markdown: full-width parentheses wrap the URL without joining the link', () => {
  assert.equal(
    render('见 https://example.com（说明）'),
    '<p>见 <a href="https://example.com" target="_blank" rel="noreferrer noopener">https://example.com</a>（说明）</p>');
  assert.equal(
    render('（https://example.com）'),
    '<p>（<a href="https://example.com" target="_blank" rel="noreferrer noopener">https://example.com</a>）</p>');
});

test('markdown: CJK characters inside a URL path are kept', () => {
  const html = render('https://zh.wikipedia.org/wiki/中文');
  assert.equal(html,
    '<p><a href="https://zh.wikipedia.org/wiki/中文" target="_blank" rel="noreferrer noopener">https://zh.wikipedia.org/wiki/中文</a></p>');
});

test('markdown: full-width quotes and semicolons stay outside the link', () => {
  assert.equal(
    render('“https://example.com”；下一句'),
    '<p>“<a href="https://example.com" target="_blank" rel="noreferrer noopener">https://example.com</a>”；下一句</p>');
});

test('markdown: a pathological autolink token is rejected in linear time', () => {
  const started = Date.now();
  const html = render(`x https://a${')'.repeat(50000)}`);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `rendering took ${elapsed}ms`);
  assert.doesNotMatch(html, /<a /);
  assert.ok(html.includes(')'.repeat(50000)), 'the text is kept verbatim');

  // Under the cap the trim path itself runs; every unbalanced closer is moved
  // out of the link without rescanning the token.
  const trimmed = render(`https://a${')'.repeat(1500)}`);
  assert.match(trimmed, /<a href="https:\/\/a"/);
  assert.ok(trimmed.includes(')'.repeat(1500)));
});

test('markdown: URLs under the autolink cap still link normally', () => {
  const long = `https://example.com/${'a'.repeat(1900)}`;
  const html = render(long);
  assert.match(html, /<a href="https:\/\/example\.com\/a{1900}"/);
  assert.match(html, new RegExp(`>https://example\\.com/a{1900}</a>`));
});

test('markdown: a hard break after a URL keeps the link and the break', () => {
  const expected = '<p>see <a href="https://e.com" target="_blank" rel="noreferrer noopener">https://e.com</a><br>next word</p>';
  assert.equal(render('see https://e.com  \nnext word'), expected);
  assert.equal(render('see https://e.com\\\nnext word'), expected);
  assert.match(render('line  \nhttps://e.com'), /<br><a href="https:\/\/e\.com"/);
});

test('markdown: hard-break markers in label, alt, code and title become spaces', () => {
  assert.equal(render('[a  \nb](https://x)'),
    '<p><a href="https://x" target="_blank" rel="noreferrer noopener">a b</a></p>');
  const img = render('![a  \nb](x.png)');
  assert.match(img, /alt="a b"/);
  assert.match(img, /data-md-src="x.png"/);
  assert.match(render('`a  \nb`'), /<code>a b<\/code>/);
  assert.match(render('[a](https://x "t  \nu")'), /title="t u"/);
});

test('markdown: prose wrapped in --- is not frontmatter', () => {
  const html = render('---\nSome paragraph\n---\nbody');
  assert.doesNotMatch(html, /md-frontmatter/);
  assert.equal((html.match(/<hr>/g) || []).length, 2);
  assert.match(html, /<p>Some paragraph<\/p>/);
  assert.match(html, /<p>body<\/p>/);
});

test('markdown: empty frontmatter falls back to horizontal rules', () => {
  const html = render('---\n---\nbody');
  assert.doesNotMatch(html, /md-frontmatter/);
  assert.equal((html.match(/<hr>/g) || []).length, 2);
  assert.match(html, /<p>body<\/p>/);
});

test('markdown: a fenced --- inside frontmatter does not close it early', () => {
  const html = render(['---', 'title: x', '```', '---', '```', '---', 'body'].join('\n'));
  assert.match(html, /md-frontmatter/);
  assert.match(html, /<span class="md-fm-key">title<\/span>/);
  assert.match(html, /<p>body<\/p>/);
});

test('markdown: CJK text and full-width punctuation can precede a bare URL', () => {
  for (const src of ['前文，https://example.com', '链接：https://example.com', '见https://example.com']) {
    assert.match(render(src), /<a href="https:\/\/example\.com"/, src);
  }
  assert.doesNotMatch(render('xxhttps://example.com'), /<a /);
  assert.match(render('https://zh.wikipedia.org/wiki/中文'), /wiki\/中文<\/a>/);
});

test('markdown: balanced parentheses inside a URL are preserved', () => {
  const html = render('(https://en.wikipedia.org/wiki/Foo_(bar))');
  assert.match(html, /\(<a href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)" target="_blank" rel="noreferrer noopener">https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)<\/a>\)/);
});

test('markdown: autolink never touches code or an existing markdown link', () => {
  const code = render('`https://example.com`');
  assert.equal(code, '<p><code>https://example.com</code></p>');
  assert.doesNotMatch(code, /<a /);

  const linked = render('[https://example.com](https://example.com)');
  assert.equal(linked.match(/<a /g).length, 1);
  assert.equal(linked, '<p><a href="https://example.com" target="_blank" rel="noreferrer noopener">https://example.com</a></p>');
});

test('markdown: two trailing spaces or a backslash produce a hard break', () => {
  assert.equal(render('a  \nb'), '<p>a<br>b</p>');
  assert.equal(render('a\\\nb'), '<p>a<br>b</p>');
  assert.equal(render('a\nb'), '<p>a b</p>');
  // The marker keeps emphasis from spanning the break and survives escaping.
  const emphasis = render('*a  \nb*');
  assert.match(emphasis, /<br>/);
  assert.doesNotMatch(emphasis, /<em>/);
});

test('markdown: hard breaks do not leak into fenced code', () => {
  const html = render('```\na  \nb\n```');
  assert.match(html, /<pre><code>a  \nb<\/code><\/pre>/);
  assert.doesNotMatch(html, /<br>/);
});

test('markdown: frontmatter renders as an escaped key/value card', () => {
  const html = render('---\ntitle: Hello\ntags: [a, b]\nplain line\n\n---\n# Body');
  assert.match(html, /^<div class="md-frontmatter">/);
  assert.match(html, /<span class="md-fm-key">title<\/span><span class="md-fm-val">Hello<\/span>/);
  assert.match(html, /<span class="md-fm-key">tags<\/span><span class="md-fm-val">\[a, b\]<\/span>/);
  assert.match(html, /<span class="md-fm-val md-fm-wide">plain line<\/span>/);
  assert.match(html, /<h1 id="body">Body<a class="md-anchor"/);
  assert.doesNotMatch(html, /<hr>/);
});

test('markdown: frontmatter values are escaped, never interpreted', () => {
  const html = render('---\nx: <script>alert(1)</script>\nurl: https://example.com\n---\nbody');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/);
  // Values are not inline-parsed, so a URL in frontmatter is not a link.
  assert.doesNotMatch(html, /<a /);
});

test('markdown: a missing closing fence or a non-first fence is not frontmatter', () => {
  const unclosed = render('---\ntitle: x');
  assert.doesNotMatch(unclosed, /md-frontmatter/);
  assert.match(unclosed, /<hr>/);
  assert.match(unclosed, /<p>title: x<\/p>/);

  const late = render('# Head\n\n---\ntitle: x\n---\nbody');
  assert.doesNotMatch(late, /md-frontmatter/);
  assert.match(late, /<hr>/);
});

test('markdown: the closing frontmatter fence may be "..."', () => {
  const html = render('---\na: 1\n...\nbody');
  assert.match(html, /<span class="md-fm-key">a<\/span><span class="md-fm-val">1<\/span>/);
  assert.match(html, /<p>body<\/p>/);
});

test('markdown: #fragment links become in-page anchors without target', () => {
  const html = render('[go](#part)');
  assert.equal(html, '<p><a class="md-inpage-link" href="#part">go</a></p>');
  assert.doesNotMatch(html, /target=/);
});

test('markdown: relative paths become file links with no href', () => {
  const html = render('[doc](./other.md#part)');
  assert.match(html, /<a class="md-file-link" data-md-href="\.\/other\.md#part"/);
  assert.match(html, /title="\.\/other\.md#part"/);
  assert.match(html, /tabindex="0" role="link">doc<\/a>/);
  assert.doesNotMatch(html, /\shref="/);
  assert.doesNotMatch(html, /target=/);
});

test('markdown: ~, .. and Windows drive paths are file links', () => {
  for (const target of ['~/notes.md', '../up/readme.md', 'C:/docs/a.md']) {
    const html = render(`[x](${target})`);
    assert.ok(html.includes(`data-md-href="${target}"`), `${target} keeps its raw target`);
    assert.doesNotMatch(html, /\shref="/);
  }
  const win = render('[x](C:\\docs\\a.md)');
  assert.match(win, /data-md-href="C:\\docs\\a\.md"/);
  assert.doesNotMatch(win, /\shref="/);
});

test('markdown: dangerous schemes degrade to plain text', () => {
  for (const target of ['javascript:alert', 'data:text/html,x', 'vbscript:msgbox', 'file:///etc/passwd', '//evil.example/x']) {
    const html = render(`[label](${target})`);
    assert.doesNotMatch(html, /<a /, `${target} must not become a link`);
    assert.match(html, /label/);
  }
});