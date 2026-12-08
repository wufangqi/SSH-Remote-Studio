'use strict';
// Dependency-free text decoding shared by the file preview. It only detects
// encodings that are safe to guess from bytes; GB18030 must be requested
// explicitly because many GBK byte pairs are also valid UTF-8. The module does
// not touch the DOM and is loaded before files.js.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AppTextCodec = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const UTF8_BOM = [0xef, 0xbb, 0xbf];
  const UTF16LE_BOM = [0xff, 0xfe];
  const UTF16BE_BOM = [0xfe, 0xff];
  const UTF32LE_BOM = [0xff, 0xfe, 0x00, 0x00];
  const UTF32BE_BOM = [0x00, 0x00, 0xfe, 0xff];
  const ENCODINGS = ['utf-8', 'utf-16le', 'utf-16be', 'gb18030'];

  function toBytes(input) {
    if (input == null) return new Uint8Array(0);
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (Array.isArray(input)) return new Uint8Array(input);
    return new Uint8Array(0);
  }

  function hasPrefix(bytes, prefix) {
    if (bytes.length < prefix.length) return false;
    for (let i = 0; i < prefix.length; i += 1) {
      if (bytes[i] !== prefix[i]) return false;
    }
    return true;
  }

  // ignoreBOM keeps a second BOM in the payload: the caller strips at most the
  // first BOM, and the decoder must not silently strip another one.
  function decoderFor(label, fatal) {
    try {
      if (typeof TextDecoder === 'undefined') return null;
      return new TextDecoder(label, { fatal: !!fatal, ignoreBOM: true });
    } catch {
      return null;
    }
  }

  function tryDecode(label, bytes, fatal) {
    const decoder = decoderFor(label, fatal);
    if (!decoder) return { ok: false, text: '' };
    try {
      return { ok: true, text: decoder.decode(bytes) };
    } catch {
      return { ok: false, text: '' };
    }
  }

  function lossyUtf8(bytes) {
    const decoded = tryDecode('utf-8', bytes, false);
    return decoded.ok ? decoded.text : '';
  }

  function result(fields) {
    return {
      text: fields.text || '',
      encoding: fields.encoding || 'unknown',
      bom: fields.bom === true,
      binary: fields.binary === true,
      supported: fields.supported === true,
      truncatedChar: fields.truncatedChar === true,
      unsupported: fields.unsupported === true,
      lossy: fields.lossy === true,
    };
  }

  function controlStats(bytes) {
    let nul = 0;
    let controls = 0;
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i];
      if (byte === 0) nul += 1;
      else if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c
        && byte !== 0x0d && byte !== 0x1b) controls += 1;
    }
    return { nul, controls };
  }

  function looksBinary(bytes) {
    if (!bytes.length) return false;
    const stats = controlStats(bytes);
    if (stats.nul > 0) {
      const ratio = stats.nul / bytes.length;
      if (ratio >= 0.01 || bytes.length < 32) return true;
    }
    return stats.controls / bytes.length >= 0.3;
  }

  // NUL parity only identifies ASCII-heavy UTF-16. A candidate whose decoded
  // text is mostly C0 controls is binary padding, not text, so reject it.
  function utf16Guess(bytes) {
    if (bytes.length < 4 || bytes.length % 2 !== 0) return null;
    let evenNul = 0;
    let oddNul = 0;
    for (let i = 0; i < bytes.length; i += 2) {
      if (bytes[i] === 0) evenNul += 1;
      if (bytes[i + 1] === 0) oddNul += 1;
    }
    const pairs = bytes.length / 2;
    const beScore = evenNul / pairs;
    const leScore = oddNul / pairs;
    let encoding = null;
    if (beScore >= 0.4 && leScore <= 0.1) encoding = 'utf-16be';
    else if (leScore >= 0.4 && beScore <= 0.1) encoding = 'utf-16le';
    if (!encoding) return null;
    const decoded = tryDecode(encoding, bytes, false);
    if (!decoded.ok) return null;
    let controls = 0;
    for (const character of decoded.text) {
      const code = character.codePointAt(0);
      if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) controls += 1;
    }
    if (decoded.text.length && controls / decoded.text.length > 0.1) return null;
    return { encoding, text: decoded.text };
  }

  // Returns how many trailing bytes belong to an incomplete UTF-8 sequence.
  // Invalid tails (for example a stray 0xFF or a broken continuation) return
  // 0 so arbitrary corruption is never retried as a truncation.
  function trailingUtf8Cut(bytes) {
    const length = bytes.length;
    if (!length) return 0;
    let start = length - 1;
    let continuations = 0;
    while (start >= 0 && continuations <= 3 && (bytes[start] & 0xc0) === 0x80) {
      start -= 1;
      continuations += 1;
    }
    if (start < 0) return 0;
    const lead = bytes[start];
    let needed = 0;
    if (lead >= 0xc2 && lead <= 0xdf) needed = 2;
    else if (lead >= 0xe0 && lead <= 0xef) needed = 3;
    else if (lead >= 0xf0 && lead <= 0xf4) needed = 4;
    else return 0;
    const present = length - start;
    if (present >= needed) return 0;
    for (let i = start + 1; i < length; i += 1) {
      if ((bytes[i] & 0xc0) !== 0x80) return 0;
    }
    return present;
  }

  // A trailing cut is only safe when this read was actually truncated. A full
  // read that ends mid-sequence is corrupt: dropping those bytes would make an
  // editable document silently lose data on the next save.
  function strictUtf8(bytes, allowTrailingCut = false) {
    const full = tryDecode('utf-8', bytes, true);
    if (full.ok) return { ok: true, text: full.text, truncatedChar: false };
    if (!allowTrailingCut) return { ok: false, text: '', truncatedChar: false };
    const cut = trailingUtf8Cut(bytes);
    if (cut > 0 && cut <= 3) {
      const prefix = tryDecode('utf-8', bytes.subarray(0, bytes.length - cut), true);
      if (prefix.ok) return { ok: true, text: prefix.text, truncatedChar: true };
    }
    return { ok: false, text: '', truncatedChar: false };
  }

  function decodeUtf8(bytes, bom, options = {}) {
    const strict = strictUtf8(bytes, options.truncated === true);
    if (strict.ok) {
      return result({
        text: strict.text,
        encoding: 'utf-8',
        bom,
        supported: !!decoderFor('utf-8', false),
        truncatedChar: strict.truncatedChar,
      });
    }
    const supported = !!decoderFor('utf-8', false);
    return result({
      text: lossyUtf8(bytes),
      encoding: 'utf-8',
      bom,
      supported,
      unsupported: !supported,
      lossy: true,
    });
  }

  function decodeUtf16(bytes, encoding) {
    const decoded = tryDecode(encoding, bytes, false);
    return result({
      text: decoded.ok ? decoded.text : lossyUtf8(bytes),
      encoding,
      supported: decoded.ok,
      unsupported: !decoded.ok,
      lossy: !decoded.ok,
    });
  }

  function decodeGb18030(bytes) {
    const decoded = tryDecode('gb18030', bytes, false);
    return result({
      text: decoded.ok ? decoded.text : lossyUtf8(bytes),
      encoding: 'gb18030',
      supported: decoded.ok,
      unsupported: !decoded.ok,
      lossy: !decoded.ok,
    });
  }

  // Manual UTF-8 must not bypass the binary guard: NUL bytes are legal UTF-8,
  // so UTF-16/binary input could otherwise look clean and be saved back as a
  // mangled UTF-8 file. A NUL is never useful in the text editor, so any NUL
  // wins over the normal binary thresholds.
  function explicitUtf8IsBinary(bytes) {
    if (!bytes.length) return false;
    return controlStats(bytes).nul > 0 || looksBinary(bytes);
  }

  // User-selected encodings bypass detection; only the matching byte order mark
  // is removed. A manual UTF-8 choice still gets strict decoding, so corrupt
  // input is surfaced as lossy instead of silently producing replacement text.
  function decodeExplicit(bytes, encoding, options = {}) {
    if (encoding === 'utf-8') {
      const bom = hasPrefix(bytes, UTF8_BOM);
      const payload = bom ? bytes.subarray(UTF8_BOM.length) : bytes;
      if (explicitUtf8IsBinary(payload)) {
        return result({ binary: true, unsupported: true, lossy: true });
      }
      return decodeUtf8(payload, bom, options);
    }
    if (encoding === 'utf-16le') {
      const bom = hasPrefix(bytes, UTF16LE_BOM);
      return decodeUtf16(bom ? bytes.subarray(UTF16LE_BOM.length) : bytes, encoding);
    }
    if (encoding === 'utf-16be') {
      const bom = hasPrefix(bytes, UTF16BE_BOM);
      return decodeUtf16(bom ? bytes.subarray(UTF16BE_BOM.length) : bytes, encoding);
    }
    if (encoding === 'gb18030') return decodeGb18030(bytes);
    return null;
  }

  function decode(bytes, options = {}) {
    const input = toBytes(bytes);
    const opts = options || {};
    if (opts.encoding && opts.encoding !== 'auto') {
      const explicit = decodeExplicit(input, opts.encoding, opts);
      if (explicit) return explicit;
    }

    if (input.length === 0) {
      return result({ encoding: 'utf-8', supported: !!decoderFor('utf-8', false) });
    }
    // UTF-32 shares a prefix with UTF-16LE; it must be rejected before the
    // UTF-16 BOM check or it would decode as garbage UTF-16.
    if (hasPrefix(input, UTF32LE_BOM) || hasPrefix(input, UTF32BE_BOM)) {
      return result({ binary: false, unsupported: true });
    }
    if (hasPrefix(input, UTF8_BOM)) {
      return decodeUtf8(input.subarray(UTF8_BOM.length), true, opts);
    }
    if (hasPrefix(input, UTF16LE_BOM)) {
      return decodeUtf16(input.subarray(UTF16LE_BOM.length), 'utf-16le');
    }
    if (hasPrefix(input, UTF16BE_BOM)) {
      return decodeUtf16(input.subarray(UTF16BE_BOM.length), 'utf-16be');
    }
    const guessed = utf16Guess(input);
    if (guessed) {
      return result({
        text: guessed.text,
        encoding: guessed.encoding,
        supported: !!decoderFor(guessed.encoding, false),
      });
    }
    if (looksBinary(input)) {
      return result({ binary: true, unsupported: true, lossy: true });
    }
    const strict = strictUtf8(input, opts.truncated === true);
    if (strict.ok) {
      return result({
        text: strict.text,
        encoding: 'utf-8',
        supported: !!decoderFor('utf-8', false),
        truncatedChar: strict.truncatedChar,
      });
    }
    return result({
      text: lossyUtf8(input),
      encoding: 'unknown',
      unsupported: true,
      lossy: true,
    });
  }

  function supportedEncodings() {
    const available = {};
    for (const encoding of ENCODINGS) {
      available[encoding] = !!decoderFor(encoding, false);
    }
    return available;
  }

  return {
    decode,
    supportedEncodings,
  };
});
